import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, tempDir } from '../../test/support.js';
import { serializeWindow } from './window-codec.js';
import { createWindowStore, type WindowStore } from './window-store.js';
import type { AggregatedWindow } from './window.js';

afterAll(cleanup);

function makeWindow(start: number, site?: string): AggregatedWindow {
  const hotspots =
    site === undefined ? [] : [{ site, events: 1, totalStall: 2_000_000, maxStall: 2_000_000 }];
  return {
    start,
    end: start + 1000,
    count: 1,
    late: 0,
    eventLoop: { max: 3, p99: 2, mean: 1 },
    memory: { heapUsedLast: 1, heapUsedMax: 2, rssLast: 3, rssMax: 4 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots },
    dropped: { samples: 0, spans: 0 },
  };
}

function newStore(maxBytes = 1_000_000, capacity = 4): WindowStore {
  const path = join(tempDir('pharn-node-diagnostics-read-before-'), 'windows.ndjson');
  return createWindowStore({ path, maxBytes, capacity });
}

const starts = (windows: AggregatedWindow[]): number[] => windows.map((w) => w.start);

describe('window store — readBefore', () => {
  it('returns the newest windows below the limit in file order, also past the capacity', async () => {
    const store = newStore();
    expect(await store.readBefore(1000, 3), 'no file yet').toEqual([]);
    // The monitored clock stepped back once, so starts are not sorted.
    for (const start of [1000, 2000, 5000, 3000, 4000, 6000, 7000]) {
      await store.append(makeWindow(start));
    }
    expect(starts(await store.readBefore(5000, 3))).toEqual([2000, 3000, 4000]);
    expect(starts(await store.readBefore(5001, 3))).toEqual([5000, 3000, 4000]);
    expect(starts(await store.readBefore(9000, 100))).toEqual([
      1000, 2000, 5000, 3000, 4000, 6000, 7000,
    ]);
    expect(await store.readBefore(1000, 3)).toEqual([]);
    await store.append(makeWindow(8000));
    expect(starts(await store.readBefore(9000, 1)), 'the store still appends').toEqual([8000]);
    await store.close();
  });

  it('skips malformed lines and a partial last line, and leaves the counters alone', async () => {
    const store = newStore();
    const line = serializeWindow(makeWindow(1000));
    await writeFile(
      store.path,
      `${line}not json\n\n{"start":2000}\n${serializeWindow(makeWindow(3000))}`,
    );
    await store.restore();
    const { skipped, bytes, restored } = store;
    await appendFile(store.path, line.slice(0, 40));
    expect(starts(await store.readBefore(9000, 10))).toEqual([1000, 3000]);
    expect({ skipped: store.skipped, bytes: store.bytes, restored: store.restored }).toEqual({
      skipped,
      bytes,
      restored,
    });
  });

  it('reads a last line that is whole but has no newline', async () => {
    const store = newStore();
    await writeFile(store.path, serializeWindow(makeWindow(1000)).trimEnd());
    expect(starts(await store.readBefore(9000, 10))).toEqual([1000]);
  });

  it('keeps multi-byte text intact across read chunks', async () => {
    const store = newStore();
    // Separators only a line reader that knows more than \n would split on, and 2 to 4 byte text.
    const windows = Array.from({ length: 800 }, (_, i) =>
      makeWindow(i * 1000, `żółć-${'日本'.repeat(i % 7)}-\u2028-🙂-${i}.js`),
    );
    const text = windows.map(serializeWindow).join('');
    expect(Buffer.byteLength(text)).toBeGreaterThan(3 * 64 * 1024);
    await writeFile(store.path, text);
    expect(await store.readBefore(800_000, 1000)).toEqual(windows);
  });

  it('skips windows that hold only errors, and they do not use up the limit', async () => {
    const store = newStore();
    for (const start of [1000, 2000]) {
      await store.append(makeWindow(start));
    }
    for (const start of [3000, 4000, 5000]) {
      await store.append({ ...makeWindow(start), count: 0 });
    }
    expect(starts(await store.readBefore(9000, 2))).toEqual([1000, 2000]);
    await store.close();
  });

  it('rejects when the signal aborts', async () => {
    const store = newStore();
    const windows = Array.from({ length: 800 }, (_, i) => makeWindow(i * 1000));
    await writeFile(store.path, windows.map(serializeWindow).join(''));
    const controller = new AbortController();
    const read = store.readBefore(800_000, 10, controller.signal);
    controller.abort();
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects when the path cannot be read', async () => {
    const path = tempDir('pharn-node-diagnostics-read-before-dir-');
    const store = createWindowStore({ path, maxBytes: 1000, capacity: 4 });
    await expect(store.readBefore(1000, 10)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('after a compaction returns only the windows the file still holds', async () => {
    const size = Buffer.byteLength(serializeWindow(makeWindow(10_000)));
    const store = newStore(size * 10 + 5, 3);
    for (let i = 10; i < 21; i += 1) {
      await store.append(makeWindow(i * 1000));
    }
    expect(starts(await store.readBefore(99_000, 100))).toEqual([18_000, 19_000, 20_000]);
    await store.close();
  });
});
