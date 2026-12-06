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

describe('collector.restore()', () => {
  it('fills the windows from the persist file before any consume(), and only once', async () => {
    const path = join(tempDir('phargus-restore-'), 'windows.ndjson');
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

  it('resolves at once without persist, and counts an unreadable file instead of rejecting', async () => {
    await expect(createCollector({ windowMs: 1000, capacity: 10 }).restore()).resolves.toBe(
      undefined,
    );

    const dir = tempDir('phargus-restore-dir-');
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
