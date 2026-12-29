import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, makeSample, tempDir } from '../../test/support.js';
import { createCollector } from './index.js';

afterAll(cleanup, 60_000);

function windowLine(start: number): string {
  return JSON.stringify({
    start,
    end: start + 1000,
    count: 1,
    late: 0,
    eventLoop: { max: 30, p99: 20, mean: 10 },
    memory: { heapUsedLast: 100, heapUsedMax: 200, rssLast: 300, rssMax: 400 },
    gc: { count: 1, totalPause: 2, maxPause: 2 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
    dropped: { samples: 0, spans: 0 },
    commit: 'a'.repeat(40),
  });
}

// Two lines the 0.4.0 collector wrote with `persist`, before windows kept `eventLoop.min`,
// `eventLoop.p50` and `gc.kinds`: a plain window, and one with every optional field 0.4.0 had.
const LINES_0_4_0 = [
  '{"start":1765700000000,"end":1765700001000,"count":2,"late":0,"eventLoop":{"max":3300000,"p99":1900000,"mean":170000},"memory":{"heapUsedLast":18000600,"heapUsedMax":18000600,"rssLast":61000600,"rssMax":61000600},"gc":{"count":4,"totalPause":3100000,"maxPause":1100000},"backpressure":{"events":0,"totalStall":0,"maxStall":0,"hotspots":[]},"dropped":{"samples":0,"spans":0}}',
  '{"start":1765700009000,"end":1765700010000,"count":2,"late":0,"eventLoop":{"max":1200000,"p99":900000,"mean":150000},"memory":{"heapUsedLast":18009600,"heapUsedMax":18009600,"rssLast":61009600,"rssMax":61009600},"gc":{"count":3,"totalPause":1400000,"maxPause":600000},"backpressure":{"events":2,"totalStall":5000000,"maxStall":3000000,"hotspots":[{"site":"/app/src/export.js:40:9","events":2,"totalStall":5000000,"maxStall":3000000}]},"dropped":{"samples":0,"spans":0},"errors":{"count":1,"items":[{"timestamp":1765700009300,"origin":"uncaught","class":"TypeError","frames":[{"file":"/app/src/orders.js","line":12,"column":7,"function":"loadOrder"}],"commit":"fa1eade47b73733d6312d5abfad33ce9e4068081","signature":"v1:10bead21cef67dc5ff92ab03c637c81136a820f5493cd272afe6c84682284f8d","signatureFlags":["no-in-app-frames"]}]},"suspended":{"count":1,"totalMs":7800},"commit":"fa1eade47b73733d6312d5abfad33ce9e4068081"}',
];

describe('collector.restore()', () => {
  it('fills the windows from the persist file before any consume(), and only once', async () => {
    const path = join(tempDir('pharn-node-diagnostics-restore-'), 'windows.ndjson');
    writeFileSync(path, `${windowLine(1000)}\n${windowLine(2000)}\n`);
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      persist: { path, maxBytes: 1_000_000 },
    });
    await collector.restore();
    expect(collector.windows.snapshot().map((window) => window.start)).toEqual([1000, 2000]);
    expect(collector.persistence?.restored).toBe(2);

    // consume() does not restore the file a second time.
    await collector.consume(Readable.from([makeSample(10_100), makeSample(11_100)]));
    expect(collector.windows.snapshot().filter((window) => window.start <= 2000)).toHaveLength(2);
    await collector.close();
  });

  it('restores a file written by 0.4.0 as it is, and new windows carry the newer fields beside it', async () => {
    const path = join(tempDir('pharn-node-diagnostics-restore-0-4-0-'), 'windows.ndjson');
    writeFileSync(path, `${LINES_0_4_0.join('\n')}\n`);
    const options = { windowMs: 1000, capacity: 10, persist: { path, maxBytes: 1_000_000 } };
    const old = LINES_0_4_0.map((line) => JSON.parse(line) as unknown);

    const first = createCollector(options);
    await first.restore();
    expect(first.persistence).toMatchObject({ restored: old.length, skipped: 0, failed: 0 });
    expect(first.windows.snapshot()).toStrictEqual(old);

    const start = 1_765_700_020_000;
    await first.consume(Readable.from([makeSample(start), makeSample(start + 1000)]));
    await first.close();
    const mixed = first.windows.snapshot();
    expect(mixed.slice(0, old.length)).toStrictEqual(old);
    expect(mixed.slice(old.length).map((w) => [w.eventLoop.min, w.eventLoop.p50])).toEqual([
      [1, 9],
      [1, 9],
    ]);
    expect(mixed.at(-1)?.gc.kinds).toEqual({ minor: 1, major: 0, incremental: 0, weakcb: 0 });

    const second = createCollector(options);
    await second.restore();
    expect(second.persistence).toMatchObject({ restored: mixed.length, skipped: 0, failed: 0 });
    expect(second.windows.snapshot()).toStrictEqual(mixed);
    await second.close();
  });

  it('resolves at once without persist, and counts an unreadable file instead of rejecting', async () => {
    await expect(createCollector({ windowMs: 1000, capacity: 10 }).restore()).resolves.toBe(
      undefined,
    );

    const dir = tempDir('pharn-node-diagnostics-restore-dir-');
    // A directory where the file should be: reading it fails.
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      persist: { path: dir, maxBytes: 1_000_000 },
    });
    await expect(collector.restore()).resolves.toBeUndefined();
    expect(collector.windows.snapshot()).toEqual([]);
    expect(collector.persistence?.failed).toBe(1);
    await collector.close();
  });
});
