import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createCollector, withCommit } from './collector.js';
import { classifyRecord, parseHeaderRecord } from './record-guard.js';
import type { IgnoredReason } from './record-guard.js';
import { parseWindowLine, serializeWindow } from './window-codec.js';

const SHA = 'fa1eade47b73733d6312d5abfad33ce9e4068081';
const PID = 4100;
const WINDOW_MS = 1000;
const T0 = 1_700_000_000_000;

function sample(timestamp: number, pid = PID): Record<string, unknown> {
  return {
    timestamp,
    eventLoop: { min: 0, max: 5, mean: 2, p50: 2, p99: 4 },
    memory: { heapUsed: 100, heapTotal: 200, rss: 1000, external: 0, arrayBuffers: 0 },
    gc: { count: 1, totalPause: 3, maxPause: 3 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
    dropped: { samples: 0, spans: 0 },
    pid,
  };
}

function span(spanId: string): Record<string, unknown> {
  return {
    type: 'span',
    traceId: 'a'.repeat(32),
    spanId,
    name: 'GET /users',
    method: 'GET',
    path: '/users',
    statusCode: 200,
    startTimeMs: T0,
    durationNs: 1_500_000,
  };
}

/** Consumes `records` in one run; returns the collector and every ignored reason. */
async function collect(records: unknown[]) {
  const reasons: IgnoredReason[] = [];
  const collector = createCollector({
    windowMs: WINDOW_MS,
    capacity: 16,
    onIgnored: (_record, reason) => reasons.push(reason),
  });
  await collector.consume(Readable.from(records));
  return { collector, reasons };
}

describe('the collector attaches the header commit', () => {
  it('to every window and span of the run', async () => {
    const { collector, reasons } = await collect([
      { type: 'header', pid: PID, commit: SHA },
      sample(T0),
      span('b'.repeat(16)),
      sample(T0 + WINDOW_MS),
      span('c'.repeat(16)),
      sample(T0 + 2 * WINDOW_MS),
    ]);
    const windows = collector.windows.snapshot();
    const spans = collector.spans.snapshot();
    expect(windows).toHaveLength(3);
    expect(spans).toHaveLength(2);
    for (const record of [...windows, ...spans]) {
      expect(record.commit).toBe(SHA);
    }
    expect(reasons).toEqual([]);
    expect(collector.ignored).toBe(0);
  });

  it('to the live listener events too', async () => {
    const seen: Array<string | undefined> = [];
    const collector = createCollector({ windowMs: WINDOW_MS, capacity: 16 });
    collector.subscribe({
      window: (w) => seen.push(w.commit),
      span: (s) => seen.push(s.commit),
    });
    await collector.consume(
      Readable.from([{ type: 'header', pid: PID, commit: SHA }, sample(T0), span('d'.repeat(16))]),
    );
    expect(seen).toEqual([SHA, SHA]);
  });

  it('and hands the header line to a listener once, before the records, but not another process’s', async () => {
    const seen: unknown[] = [];
    const collector = createCollector({ windowMs: WINDOW_MS, capacity: 16 });
    collector.subscribe({
      header: (header) => seen.push(header),
      span: () => seen.push('span'),
    });
    await collector.consume(
      Readable.from([
        { type: 'header', pid: PID, nodeVersion: '18.19.1', commit: SHA },
        sample(T0),
        span('d'.repeat(16)),
        { type: 'header', pid: PID + 1, nodeVersion: '20.11.0' },
      ]),
    );
    expect(seen).toEqual([
      { type: 'header', pid: PID, nodeVersion: '18.19.1', commit: SHA },
      'span',
    ]);
  });

  it('not at all without a header, or with a header that ignored the value', async () => {
    for (const first of [undefined, { type: 'header', pid: PID, commitIgnored: 1 }]) {
      const records = [sample(T0), span('e'.repeat(16)), sample(T0 + WINDOW_MS)];
      const { collector } = await collect(first === undefined ? records : [first, ...records]);
      for (const record of [...collector.windows.snapshot(), ...collector.spans.snapshot()]) {
        expect(record).not.toHaveProperty('commit');
      }
    }
  });

  it('skips and counts a malformed header; a header from another process does not name the windows’ commit', async () => {
    const { collector, reasons } = await collect([
      sample(T0),
      { type: 'header', pid: PID, commit: 'not-a-sha' },
      { type: 'header', pid: PID + 1, commit: SHA },
      sample(T0 + WINDOW_MS),
    ]);
    expect(reasons).toEqual(['malformed']);
    for (const window of collector.windows.snapshot()) {
      expect(window).not.toHaveProperty('commit');
    }
  });

  it('withCommit is the one attachment, for any record kind', () => {
    const error = { type: 'error', message: 'boom' };
    expect(withCommit(error, SHA)).toEqual({ ...error, commit: SHA });
    expect(withCommit(error, undefined)).toBe(error);
  });
});

describe('the header record', () => {
  it('parses to the agent fields only, the commit lowercased', () => {
    expect(
      parseHeaderRecord({ type: 'header', pid: 7, commit: SHA.toUpperCase(), extra: true }),
    ).toEqual({ type: 'header', pid: 7, commit: SHA });
    expect(parseHeaderRecord({ type: 'header', pid: 7, commitIgnored: 1 })).toEqual({
      type: 'header',
      pid: 7,
      commitIgnored: 1,
    });
  });

  it('keeps a Node.js version of three numbers; any other is left out, and the commit stays', () => {
    const header = { type: 'header', pid: 7, commit: SHA };
    expect(parseHeaderRecord({ ...header, nodeVersion: '22.18.0' })).toEqual({
      ...header,
      nodeVersion: '22.18.0',
    });
    for (const nodeVersion of ['v22.18.0', '25.0.0-nightly20260101', '22', '', 22, null, {}]) {
      expect(parseHeaderRecord({ ...header, nodeVersion })).toEqual(header);
    }
  });

  it('is malformed with a bad pid, commit or count, and never foreign', () => {
    for (const bad of [
      { type: 'header' },
      { type: 'header', pid: 7, commit: 'a'.repeat(10_000) },
      { type: 'header', pid: 7, commitIgnored: -1 },
    ]) {
      expect(parseHeaderRecord(bad)).toBeUndefined();
      expect(classifyRecord(bad)).toBe('malformed');
    }
    expect(classifyRecord({ type: 'header', pid: 7, commit: SHA })).toBe('header');
  });
});

describe('a persisted window', () => {
  it('keeps its commit, and a line with a bad commit is not restored', async () => {
    const { collector } = await collect([
      { type: 'header', pid: PID, commit: SHA },
      sample(T0),
      sample(T0 + WINDOW_MS),
    ]);
    const [window] = collector.windows.snapshot();
    if (window === undefined) {
      throw new Error('no window');
    }
    expect(parseWindowLine(serializeWindow(window))).toEqual(window);
    expect(parseWindowLine(serializeWindow({ ...window, commit: 'not-a-sha' }))).toBeUndefined();
    const withoutCommit = { ...window };
    delete withoutCommit.commit;
    expect(parseWindowLine(serializeWindow(withoutCommit))).toEqual(withoutCommit);
  });
});
