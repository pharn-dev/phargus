import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, makeSample, tempDir } from '../../test/support.js';
import { compareCommits } from './commit-regression.js';
import { createCollector, type AggregatedWindow, type Collector } from './index.js';

// CORE-1325: request time per route template, compared between two commits. Each run is one process
// of one commit, one sample per window followed by the spans of that window, as the agent writes them.

afterAll(cleanup, 60_000);

const WINDOW_MS = 1000;
const MS = 1_000_000;
const OLDER = '0123456789abcdef0123456789abcdef01234567';
const OLD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const NEW = 'fa1eade47b73733d6312d5abfad33ce9e4068081';
const START = 1_700_000_000_000;

/** The process that runs each commit, and when its first window starts. */
const PROCESSES: Record<string, { pid: number; start: number }> = {
  [OLDER]: { pid: 4000, start: START - 100 * WINDOW_MS },
  [OLD]: { pid: 4100, start: START },
  [NEW]: { pid: 4200, start: START + 100 * WINDOW_MS },
};

/** One request: its raw path, its duration in ms and, with a framework integration, its template. */
type Request = { path: string; ms: number; route?: string };

function spanLine({ path, ms, route }: Request): unknown {
  return {
    type: 'span',
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: `GET ${path}`,
    method: 'GET',
    path,
    statusCode: 200,
    startTimeMs: START,
    durationNs: ms * MS,
    ...(route === undefined ? {} : { route }),
  };
}

type Run = { commit: string; windows?: number; requests: (window: number) => Request[] };

function runLines({ commit, windows = 25, requests }: Run): unknown[] {
  const process = PROCESSES[commit];
  if (process === undefined) throw new Error(`no process runs ${commit}`);
  const { pid, start } = process;
  const lines: unknown[] = [{ type: 'header', pid, commit }];
  for (let i = 0; i < windows; i += 1) {
    lines.push({ ...makeSample(start + i * WINDOW_MS), pid }, ...requests(i).map(spanLine));
  }
  return lines;
}

async function compare(...runs: Run[]): Promise<Collector> {
  const collector = createCollector({ windowMs: WINDOW_MS, capacity: 300 });
  for (const run of runs) await collector.consume(Readable.from(runLines(run)));
  return collector;
}

const orders = (ms: number, i = 17): Request => ({
  path: `/orders/${String(i)}`,
  ms,
  route: '/orders/:id',
});
const users = (ms: number, i = 42): Request => ({
  path: `/users/${String(i)}`,
  ms,
  route: '/users/:id',
});

/** The verdict for one template whose request time goes from `before` to `after` ms. */
async function verdictFor(before: number, after: number): Promise<string | undefined> {
  const { regression } = await compare(
    { commit: OLD, requests: () => [orders(before)] },
    { commit: NEW, requests: () => [orders(after)] },
  );
  return regression?.routes?.comparisons[0]?.verdict;
}

describe('request time per route template, by commit', () => {
  it('reports a regression only for the route that got two times slower', async () => {
    const collector = await compare(
      { commit: OLD, requests: (i) => [users(10, i), orders(10, i), orders(10, i + 100)] },
      { commit: NEW, requests: (i) => [users(10, i), orders(20, i), orders(20, i + 100)] },
    );
    const report = collector.regression;
    expect(report?.routes).toEqual({
      comparisons: [
        {
          route: '/orders/:id',
          verdict: 'regression',
          previous: { commit: OLD, value: 10 * MS, windows: 25 },
          current: { commit: NEW, value: 20 * MS, windows: 25 },
        },
        {
          route: '/users/:id',
          verdict: 'no-regression',
          previous: { commit: OLD, value: 10 * MS, windows: 25 },
          current: { commit: NEW, value: 10 * MS, windows: 25 },
        },
      ],
      notEnoughData: 0,
      dropped: 0,
    });
    expect(report?.comparisons.map((c) => c.verdict)).toEqual(['no-regression', 'no-regression']);
    // The raw path is never a key, and reaches neither the windows nor the report.
    const kept = JSON.stringify([collector.windows.snapshot(), report]);
    expect(kept).toContain('/orders/:id');
    expect(kept).not.toMatch(/\/(orders|users)\/\d/);
  });

  it('adds nothing for requests without a template', async () => {
    const collector = await compare(
      { commit: OLD, requests: (i) => [{ path: `/orders/${String(i)}`, ms: 10 }] },
      { commit: NEW, requests: (i) => [{ path: `/orders/${String(i)}`, ms: 20 }] },
    );
    expect(collector.spans.snapshot()).toHaveLength(50);
    for (const window of collector.windows.snapshot()) expect(window).not.toHaveProperty('routes');
    expect(collector.regression).toBeDefined();
    expect(collector.regression).not.toHaveProperty('routes');
  });

  it('counts, and does not list, a route with 19 windows on one commit', async () => {
    const run = (windows: number): Promise<Collector> =>
      compare(
        { commit: OLD, requests: () => [orders(10)] },
        { commit: NEW, windows, requests: () => [orders(20)] },
      );
    const { regression } = await run(19);
    expect(regression?.routes).toEqual({ comparisons: [], notEnoughData: 1, dropped: 0 });
    expect((await run(20)).regression?.routes?.comparisons[0]?.verdict).toBe('regression');
  });

  it('needs windows, not requests: 1000 spans in one window are not enough', async () => {
    const { regression } = await compare(
      { commit: OLD, requests: () => [orders(10)] },
      {
        commit: NEW,
        requests: (i) => (i === 3 ? Array.from({ length: 1000 }, () => orders(20)) : []),
      },
    );
    expect(regression?.routes).toEqual({ comparisons: [], notEnoughData: 1, dropped: 0 });
  });

  it('counts a route served by one commit only as not enough data', async () => {
    const { regression } = await compare(
      { commit: OLD, requests: () => [users(10)] },
      { commit: NEW, requests: () => [users(10), orders(500)] },
    );
    expect(regression?.routes?.comparisons.map((c) => c.route)).toEqual(['/users/:id']);
    expect(regression?.routes?.notEnoughData).toBe(1);
  });

  it('compares 64 templates per window and says how many spans it left out', async () => {
    const requests = (): Request[] =>
      Array.from({ length: 65 }, (_, i) => ({ path: '/x', ms: 10, route: `/r${String(i)}` }));
    const collector = await compare({ commit: OLD, requests }, { commit: NEW, requests });
    const routes = collector.regression?.routes;
    expect(routes?.comparisons).toHaveLength(64);
    expect(routes?.comparisons.map((c) => c.route)).not.toContain('/r64');
    expect(routes?.dropped).toBe(collector.windows.snapshot().length);
    expect(routes?.dropped).toBe(50);
  });

  it('lists regressions first, then by route', async () => {
    const requests = (slow: number) => (): Request[] => [
      { path: '/z', ms: slow, route: '/z' },
      { path: '/c', ms: 10, route: '/c' },
      { path: '/b', ms: slow, route: '/b' },
      { path: '/a', ms: 10, route: '/a' },
    ];
    const { regression } = await compare(
      { commit: OLD, requests: requests(10) },
      { commit: NEW, requests: requests(20) },
    );
    expect(regression?.routes?.comparisons.map((c) => c.route)).toEqual(['/b', '/z', '/a', '/c']);
  });

  it('leaves out the windows of a commit before the previous one', async () => {
    const { regression } = await compare(
      { commit: OLDER, requests: () => [orders(50), { path: '/gone', ms: 50, route: '/gone' }] },
      { commit: OLD, requests: () => [orders(10)] },
      { commit: NEW, requests: () => [orders(20)] },
    );
    expect(regression?.routes).toEqual({
      comparisons: [
        {
          route: '/orders/:id',
          verdict: 'regression',
          previous: { commit: OLD, value: 10 * MS, windows: 25 },
          current: { commit: NEW, value: 20 * MS, windows: 25 },
        },
      ],
      notEnoughData: 0,
      dropped: 0,
    });
  });

  it('saturates the dropped count', () => {
    const window = (commit: string): AggregatedWindow => ({
      start: START,
      end: START + WINDOW_MS,
      count: 1,
      late: 0,
      eventLoop: { max: 3, p99: 2, mean: 1 },
      memory: { heapUsedLast: 1, heapUsedMax: 2, rssLast: 3, rssMax: 4 },
      gc: { count: 0, totalPause: 0, maxPause: 0 },
      backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
      dropped: { samples: 0, spans: 0 },
      commit,
      routes: { dropped: Number.MAX_SAFE_INTEGER, items: [] },
    });
    expect(compareCommits([window(OLD), window(NEW)])?.routes?.dropped).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it('needs a rise of 25 % and of 5 ms', async () => {
    expect(await verdictFor(20, 25)).toBe('regression');
    expect(await verdictFor(10, 12)).toBe('no-regression');
    // Two times slower, but by 1 ms.
    expect(await verdictFor(1, 2)).toBe('no-regression');
    // 6 ms slower, but by 6 %.
    expect(await verdictFor(100, 106)).toBe('no-regression');
    expect(await verdictFor(20, 10)).toBe('no-regression');
  });
});

describe('request time per route template, across restarts', () => {
  const persisted = (path: string): Collector =>
    createCollector({
      windowMs: WINDOW_MS,
      capacity: 300,
      persist: { path, maxBytes: 16 * 1024 * 1024 },
    });

  it('compares the commit before a restart with the one after it', async () => {
    const path = join(tempDir('pharn-node-diagnostics-route-regression-'), 'windows.ndjson');
    const first = persisted(path);
    await first.consume(
      Readable.from(runLines({ commit: OLD, requests: () => [orders(10), users(10)] })),
    );
    await first.close();
    const second = persisted(path);
    await second.consume(
      Readable.from(runLines({ commit: NEW, requests: () => [orders(20), users(10)] })),
    );
    await second.close();
    expect(second.persistence).toMatchObject({ restored: 25, skipped: 0 });
    expect(second.regression?.routes?.comparisons.map((c) => [c.route, c.verdict])).toEqual([
      ['/orders/:id', 'regression'],
      ['/users/:id', 'no-regression'],
    ]);
  });

  it('restores windows written before they kept routes, and still compares the process', async () => {
    const path = join(tempDir('pharn-node-diagnostics-route-regression-old-'), 'windows.ndjson');
    const first = persisted(path);
    await first.consume(Readable.from(runLines({ commit: OLD, requests: () => [] })));
    await first.close();
    // With no templated span the lines are the ones an earlier version wrote.
    expect(readFileSync(path, 'utf8')).not.toContain('routes');
    const second = persisted(path);
    await second.consume(Readable.from(runLines({ commit: NEW, requests: () => [orders(20)] })));
    await second.close();
    expect(second.persistence).toMatchObject({ restored: 25, skipped: 0 });
    expect(second.regression?.comparisons.map((c) => c.verdict)).toEqual([
      'no-regression',
      'no-regression',
    ]);
    expect(second.regression?.routes).toEqual({ comparisons: [], notEnoughData: 1, dropped: 0 });
  });
});
