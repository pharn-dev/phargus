import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { Alert } from './alert-evaluator.js';
import { createAlertEvaluator, createCollector } from './index.js';
import { parseWindowLine, serializeWindow } from './window-codec.js';
import type { AggregatedWindow } from './window.js';
import { makeSample } from '../../test/support.js';

type Kinds = { minor: number; major: number; incremental: number; weakcb: number };

const NO_KINDS: Kinds = { minor: 0, major: 0, incremental: 0, weakcb: 0 };

/** A sample whose `min`, `p50` and `kinds` are exactly the given values; undefined leaves one out. */
function sampleWith(
  timestamp: number,
  fields: { min?: unknown; p50?: unknown; kinds?: unknown },
): Record<string, unknown> {
  return {
    ...makeSample(timestamp),
    eventLoop: { max: 20, mean: 10, p99: 18, min: fields.min, p50: fields.p50 },
    gc: { count: 5, totalPause: 3, maxPause: 3, kinds: fields.kinds },
  };
}

/** A window as 0.4.x wrote it, without the newer fields. */
const olderWindow: AggregatedWindow = {
  start: 1000,
  end: 2000,
  count: 3,
  late: 0,
  eventLoop: { max: 5, p99: 4, mean: 2 },
  memory: { heapUsedLast: 10, heapUsedMax: 20, rssLast: 30, rssMax: 40 },
  gc: { count: 1, totalPause: 2, maxPause: 2 },
  backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
  dropped: { samples: 0, spans: 0 },
};

const fullWindow: AggregatedWindow = {
  ...olderWindow,
  eventLoop: { ...olderWindow.eventLoop, min: 1, p50: 3 },
  gc: { ...olderWindow.gc, kinds: { minor: 1, major: 0, incremental: 0, weakcb: 0 } },
};

describe('collector windows: event-loop min and p50, GC counts by kind', () => {
  it('keeps the largest min and p50 and adds up the kinds, afresh for each window', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    await collector.consume(
      Readable.from([
        sampleWith(100, {
          min: 3,
          p50: 9,
          kinds: { minor: 2, major: 1, incremental: 1, weakcb: 0 },
        }),
        sampleWith(400, {
          min: 7,
          p50: 12,
          kinds: { minor: 1, major: 0, incremental: 3, weakcb: 0 },
        }),
        sampleWith(700, {
          min: 5,
          p50: 6,
          kinds: { minor: 0, major: 1, incremental: 0, weakcb: 1 },
        }),
        sampleWith(1100, { min: 2, p50: 4, kinds: { ...NO_KINDS, minor: 1 } }),
      ]),
    );
    const [first, second] = collector.windows.snapshot();
    expect(first?.eventLoop).toEqual({ min: 7, max: 20, mean: 10, p50: 12, p99: 18 });
    expect(first?.gc.kinds).toEqual({ minor: 3, major: 2, incremental: 4, weakcb: 1 });
    expect(second?.eventLoop).toEqual({ min: 2, max: 20, mean: 10, p50: 4, p99: 18 });
    expect(second?.gc.kinds).toEqual({ ...NO_KINDS, minor: 1 });
  });

  it('accepts a sample whose fields are missing or malformed and counts each such value as 0', async () => {
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      alerts: [{ id: 'min', metric: 'eventLoop.min', comparison: '>', threshold: 0 }],
    });
    await collector.consume(
      Readable.from([
        sampleWith(100, {}),
        sampleWith(200, { min: 'x', p50: 'x', kinds: null }),
        sampleWith(300, { min: -1, p50: -1, kinds: 'x' }),
        sampleWith(400, { min: 1.5, p50: 1.5, kinds: { minor: 2, major: '3', weakcb: -1 } }),
      ]),
    );
    expect(collector.ignored).toBe(0);
    const [window] = collector.windows.snapshot();
    expect(window?.count).toBe(4);
    expect(window?.eventLoop).toEqual({ min: 0, max: 20, mean: 10, p50: 0, p99: 18 });
    expect(window?.gc.kinds).toEqual({ ...NO_KINDS, minor: 2 });
    expect(collector.alerts.snapshot()).toEqual([]);
  });

  it('saturates a kind at the largest safe integer', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    const kinds = { ...NO_KINDS, incremental: Number.MAX_SAFE_INTEGER };
    await collector.consume(
      Readable.from([sampleWith(100, { kinds }), sampleWith(200, { kinds })]),
    );
    expect(collector.windows.snapshot()[0]?.gc.kinds).toEqual(kinds);
  });
});

describe('window codec: event-loop min and p50, GC counts by kind', () => {
  it('round-trips the fields, and a line without them stays without them', () => {
    expect(parseWindowLine(serializeWindow(fullWindow))).toStrictEqual(fullWindow);
    expect(parseWindowLine(serializeWindow(olderWindow))).toStrictEqual(olderWindow);
  });

  it.each([[-1], [1.5], ['1'], [null]])('rejects a line whose min, p50 or a kind is %j', (bad) => {
    const { eventLoop, gc } = fullWindow;
    for (const changed of [
      { eventLoop: { ...eventLoop, min: bad } },
      { eventLoop: { ...eventLoop, p50: bad } },
      { gc: { ...gc, kinds: { ...NO_KINDS, weakcb: bad } } },
    ]) {
      expect(parseWindowLine(JSON.stringify({ ...fullWindow, ...changed }))).toBeUndefined();
    }
  });

  it('rejects kinds that are not an object holding all four, and drops a kind it does not know', () => {
    const lineWith = (kinds: unknown): string =>
      JSON.stringify({ ...fullWindow, gc: { ...fullWindow.gc, kinds } });
    for (const kinds of [{ minor: 1, major: 0, incremental: 0 }, [1, 0, 0, 0], null, 'x']) {
      expect(parseWindowLine(lineWith(kinds))).toBeUndefined();
    }
    expect(parseWindowLine(lineWith({ ...NO_KINDS, other: 1 }))?.gc.kinds).toStrictEqual(NO_KINDS);
  });
});

describe('alert rules: event-loop min and p50, GC counts by kind', () => {
  it('a gc.kinds.major rule fires on the sum of a window and resolves on the next', async () => {
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      alerts: [{ id: 'major', metric: 'gc.kinds.major', comparison: '>=', threshold: 2 }],
    });
    const major = { ...NO_KINDS, major: 1 };
    await collector.consume(
      Readable.from([
        sampleWith(100, { kinds: major }),
        sampleWith(600, { kinds: major }),
        sampleWith(1100, { kinds: major }),
      ]),
    );
    expect(collector.alerts.snapshot()).toMatchObject([
      { ruleId: 'major', state: 'firing', observed: 2, windowStart: 0 },
      { ruleId: 'major', state: 'resolved', observed: 1, windowStart: 1000 },
    ]);
  });

  it('a window without the fields reads as 0: nothing fires and nothing throws', async () => {
    const metrics = [
      'eventLoop.min',
      'eventLoop.p50',
      'gc.kinds.minor',
      'gc.kinds.major',
      'gc.kinds.incremental',
      'gc.kinds.weakcb',
    ] as const;
    const evaluator = createAlertEvaluator(
      metrics.map((metric) => ({ id: metric, metric, comparison: '>', threshold: 0 })),
    );
    evaluator.end(olderWindow);
    const alerts: Alert[] = [];
    for await (const alert of evaluator) {
      alerts.push(alert as Alert);
    }
    expect(alerts).toEqual([]);
  });
});
