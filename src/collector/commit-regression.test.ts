import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createCollector, type Collector } from './collector.js';
import {
  compareCommits,
  MIN_REGRESSION_WINDOWS,
  type CommitRegressionReport,
} from './commit-regression.js';
import type { AggregatedWindow } from './window.js';

// CORE-529: replayed soak runs. Each run is one process of one commit, consumed into the same
// collector as a restarted app's output would be; its samples carry seeded noise (a fixed-seed
// PRNG, so a failure reproduces), one sample per window.

const WINDOW_MS = 1000;
const MIB = 1_048_576;
const MS = 1_000_000;
const OLD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const NEW = 'fa1eade47b73733d6312d5abfad33ce9e4068081';

/** mulberry32: a small deterministic PRNG, uniform in [0, 1). */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Run = {
  commit: string;
  pid: number;
  windows: number;
  /** Typical event-loop p99, in ms. */
  lagMs: number;
  /** Typical heap after GC, in MiB. */
  heapMiB: number;
};

/**
 * One process's lines: its header, then one sample per window from `start`. The p99 varies by
 * ±20 % with a 50 ms spike in about one window in twenty; the heap by ±4 MiB.
 */
function runLines(run: Run, start: number, random: () => number): unknown[] {
  const lines: unknown[] = [{ type: 'header', pid: run.pid, commit: run.commit }];
  for (let i = 0; i < run.windows; i += 1) {
    const spike = random() < 0.05 ? 50 * MS : 0;
    const p99 = Math.trunc(run.lagMs * MS * (0.8 + 0.4 * random())) + spike;
    const heap = Math.trunc(run.heapMiB * MIB + (random() - 0.5) * 8 * MIB);
    lines.push({
      timestamp: start + i * WINDOW_MS,
      eventLoop: { min: 0, max: p99, mean: Math.trunc(p99 / 4), p50: Math.trunc(p99 / 4), p99 },
      memory: { heapUsed: heap, heapTotal: heap * 2, rss: heap * 3, external: 0, arrayBuffers: 0 },
      gc: { count: 1, totalPause: MS, maxPause: MS },
      backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
      dropped: { samples: 0, spans: 0 },
      pid: run.pid,
    });
  }
  return lines;
}

/** Consumes the two runs in turn into one collector; returns it and every report it emitted. */
async function soak(
  before: Omit<Run, 'commit' | 'pid'>,
  after: Omit<Run, 'commit' | 'pid'>,
  seed: number,
): Promise<{ collector: Collector; reports: CommitRegressionReport[] }> {
  const random = prng(seed);
  const collector = createCollector({ windowMs: WINDOW_MS, capacity: 300 });
  const reports: CommitRegressionReport[] = [];
  collector.subscribe({ regression: (report) => reports.push(report) });
  const start = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS - 3_600_000;
  const first = { ...before, commit: OLD, pid: 4100 };
  await collector.consume(Readable.from(runLines(first, start, random)));
  const second = { ...after, commit: NEW, pid: 4200 };
  const secondStart = start + (first.windows + 10) * WINDOW_MS;
  await collector.consume(Readable.from(runLines(second, secondStart, random)));
  return { collector, reports };
}

function verdicts(report: CommitRegressionReport | undefined): Record<string, string> {
  return Object.fromEntries((report?.comparisons ?? []).map((c) => [c.measure, c.verdict]));
}

const STEADY = { windows: 40, lagMs: 12, heapMiB: 80 };

describe('a runtime regression tied to the commit it started on', () => {
  it('a soak run with a seeded slowdown on the second commit reports it, with both commits', async () => {
    const { collector } = await soak(STEADY, { ...STEADY, lagMs: 30 }, 529);
    const report = collector.regression;
    expect(report?.advisory).toBe(true);
    const lag = report?.comparisons.find((c) => c.measure === 'eventLoop.p99');
    expect(lag?.verdict).toBe('regression');
    expect(lag?.previous.commit).toBe(OLD);
    expect(lag?.current.commit).toBe(NEW);
    expect(lag?.previous.windows).toBeGreaterThanOrEqual(MIN_REGRESSION_WINDOWS);
    expect(lag?.current.windows).toBeGreaterThanOrEqual(MIN_REGRESSION_WINDOWS);
    expect(lag?.previous.value).toBeGreaterThan(9 * MS);
    expect(lag?.previous.value).toBeLessThan(15 * MS);
    expect(lag?.current.value).toBeGreaterThan(24 * MS);
    for (const side of [lag?.previous, lag?.current]) {
      expect(Number.isSafeInteger(side?.value)).toBe(true);
    }
    expect(verdicts(report)['heapAfterGc']).toBe('no-regression');
  });

  it('reports a heap that grew on the second commit', async () => {
    const { collector } = await soak(STEADY, { ...STEADY, heapMiB: 160 }, 530);
    expect(verdicts(collector.regression)).toEqual({
      'eventLoop.p99': 'no-regression',
      heapAfterGc: 'regression',
    });
  });

  it('a soak run with the same code on both commits reports nothing in 20 repeats', async () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const { collector, reports } = await soak(STEADY, STEADY, seed);
      expect(verdicts(collector.regression), `seed ${String(seed)}`).toEqual({
        'eventLoop.p99': 'no-regression',
        heapAfterGc: 'no-regression',
      });
      for (const report of reports) {
        for (const comparison of report.comparisons) {
          expect(comparison.verdict, `seed ${String(seed)}`).not.toBe('regression');
        }
      }
    }
  });

  it('a run with too few requests says "not enough data", never "no regression"', async () => {
    const { collector, reports } = await soak(STEADY, { ...STEADY, windows: 5, lagMs: 60 }, 531);
    expect(verdicts(collector.regression)).toEqual({
      'eventLoop.p99': 'not-enough-data',
      heapAfterGc: 'not-enough-data',
    });
    const lag = collector.regression?.comparisons[0];
    expect(lag?.current).toMatchObject({ commit: NEW, windows: 5 });
    // Every report while the second commit was young said the same.
    expect(reports.length).toBeGreaterThan(0);
    for (const report of reports) {
      expect(Object.values(verdicts(report))).toEqual(['not-enough-data', 'not-enough-data']);
    }
  });

  it('has nothing to report for one commit, or for windows that name none', async () => {
    const { collector } = await soak(STEADY, STEADY, 532);
    const windows = collector.windows.snapshot();
    expect(compareCommits(windows.filter((w) => w.commit === NEW))).toBeUndefined();
    // The newest window names no commit: the running commit is unknown.
    const unnamed = { ...windows[0] } as AggregatedWindow;
    delete unnamed.commit;
    expect(compareCommits([...windows, unnamed])).toBeUndefined();
    expect(compareCommits([])).toBeUndefined();
    expect(createCollector({ windowMs: WINDOW_MS, capacity: 4 }).regression).toBeUndefined();
  });

  it('leaves out windows of samples taken after a stop, and windows without a GC', () => {
    const base = {
      start: 0,
      end: WINDOW_MS,
      count: 1,
      late: 0,
      eventLoop: { max: MS, p99: MS, mean: MS },
      memory: { heapUsedLast: MIB, heapUsedMax: MIB, rssLast: MIB, rssMax: MIB },
      gc: { count: 1, totalPause: 0, maxPause: 0 },
      backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
      dropped: { samples: 0, spans: 0 },
    } satisfies AggregatedWindow;
    const windows: AggregatedWindow[] = [
      { ...base, commit: OLD },
      { ...base, commit: NEW, suspended: { count: 1, totalMs: 9000 } },
      { ...base, commit: NEW, gc: { count: 0, totalPause: 0, maxPause: 0 } },
    ];
    const [lag, heap] = compareCommits(windows)?.comparisons ?? [];
    expect(lag).toMatchObject({ previous: { windows: 1 }, current: { windows: 1 } });
    expect(heap).toMatchObject({ previous: { windows: 1 }, current: { windows: 1 } });
    expect(lag?.current.value).toBe(MS);
  });
});
