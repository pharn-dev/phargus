import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createCollector } from './index.js';
import { parseWindowLine, serializeWindow } from './window-codec.js';
import { makeSample } from '../../test/support.js';

// A sample with `suspendedMs` was taken right after the process resumed from a stop: its
// event-loop figures say nothing about the event loop, so no window or alert reads them.

const FREEZE_NS = 9_997_000_000;

/** The sample an agent writes on resume; its figures are what an agent before CORE-549 wrote. */
function resumedSample(timestamp: number, suspendedMs: unknown): Record<string, unknown> {
  return {
    ...makeSample(timestamp, FREEZE_NS),
    eventLoop: { min: FREEZE_NS, max: FREEZE_NS, mean: FREEZE_NS, p50: FREEZE_NS, p99: FREEZE_NS },
    suspendedMs,
  };
}

describe('collector: suspended samples', () => {
  it('an event-loop p99 alert does not fire on the resumed sample, and the window counts the suspension', async () => {
    const collector = createCollector({
      windowMs: 1000,
      capacity: 20,
      alerts: [
        { id: 'loop-p99', metric: 'eventLoop.p99', comparison: '>', threshold: 1_000_000_000 },
        { id: 'loop-max', metric: 'eventLoop.max', comparison: '>', threshold: 1_000_000_000 },
        { id: 'loop-mean', metric: 'eventLoop.mean', comparison: '>', threshold: 1_000_000_000 },
        { id: 'loop-min', metric: 'eventLoop.min', comparison: '>', threshold: 1_000_000_000 },
        { id: 'loop-p50', metric: 'eventLoop.p50', comparison: '>', threshold: 1_000_000_000 },
      ],
    });
    await collector.consume(
      Readable.from([
        makeSample(100),
        makeSample(1100),
        resumedSample(11_100, 9900),
        makeSample(11_600, 40),
        makeSample(12_100),
      ]),
    );
    expect(collector.alerts.snapshot()).toEqual([]);

    const windows = collector.windows.snapshot();
    const resumed = windows.find((window) => window.start === 11_000);
    // Only the other sample of the window feeds its event-loop figures: min 1, max 40, p50 9,
    // p99 18, mean 10.
    expect(resumed?.eventLoop).toEqual({ min: 1, max: 40, p50: 9, p99: 18, mean: 10 });
    expect(resumed?.count).toBe(2);
    expect(resumed?.suspended).toEqual({ count: 1, totalMs: 9900 });
    // Everything but the event loop still counts.
    expect(resumed?.gc.count).toBe(2);
    expect(windows.filter((window) => window.suspended !== undefined)).toHaveLength(1);
  });

  it('a window holding only a resumed sample reads zero event-loop delay', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 20 });
    await collector.consume(Readable.from([resumedSample(5100, 4000), resumedSample(5900, 2000)]));
    const [window] = collector.windows.snapshot();
    expect(window?.eventLoop).toEqual({ min: 0, max: 0, p50: 0, p99: 0, mean: 0 });
    // Their collections still count, by kind as well.
    expect(window?.gc.kinds).toEqual({ minor: 2, major: 0, incremental: 0, weakcb: 0 });
    expect(window?.suspended).toEqual({ count: 2, totalMs: 6000 });
  });

  it('a suspendedMs that is not a positive safe integer is ignored and the sample counts as usual', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 20 });
    await collector.consume(
      Readable.from([
        resumedSample(100, 0),
        resumedSample(200, -5),
        resumedSample(300, '9900'),
        resumedSample(400, 1.5),
      ]),
    );
    const [window] = collector.windows.snapshot();
    expect(window?.eventLoop.max).toBe(FREEZE_NS);
    expect(window?.suspended).toBeUndefined();
  });

  it('a persisted window keeps its suspension count, and a malformed one is rejected', () => {
    const without = {
      start: 0,
      end: 1000,
      count: 1,
      late: 0,
      eventLoop: { max: 0, p99: 0, mean: 0 },
      memory: { heapUsedLast: 1, heapUsedMax: 1, rssLast: 1, rssMax: 1 },
      gc: { count: 0, totalPause: 0, maxPause: 0 },
      backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
      dropped: { samples: 0, spans: 0 },
    };
    const window = { ...without, suspended: { count: 1, totalMs: 9900 } };
    expect(parseWindowLine(serializeWindow(window))).toEqual(window);
    expect(parseWindowLine(serializeWindow(without))).toEqual(without);
    expect(
      parseWindowLine(JSON.stringify({ ...window, suspended: { count: -1, totalMs: 0 } })),
    ).toBeUndefined();
    expect(parseWindowLine(JSON.stringify({ ...window, suspended: 'yes' }))).toBeUndefined();
  });
});
