import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { makeSample } from '../../test/support.js';
import { createCollector, type AggregatedWindow } from './index.js';
import {
  addRouteSpan,
  closeRoutes,
  MAX_ROUTE_DURATIONS,
  MAX_WINDOW_ROUTE_LENGTH,
  MAX_WINDOW_ROUTES,
  median,
  openRoutes,
} from './window-routes.js';

// CORE-1325: a window keeps the median request time per route template, in bounded memory.

const T0 = 1_700_000_000_000;

function span(route: string | undefined, durationNs: number): Record<string, unknown> {
  return {
    type: 'span',
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'GET /orders/17',
    method: 'GET',
    path: '/orders/17',
    statusCode: 200,
    startTimeMs: T0,
    durationNs,
    ...(route === undefined ? {} : { route }),
  };
}

async function windowsOf(records: unknown[]): Promise<AggregatedWindow[]> {
  const collector = createCollector({ windowMs: 1000, capacity: 10 });
  await collector.consume(Readable.from(records));
  return collector.windows.snapshot();
}

describe('median', () => {
  it('is the lower median: the middle value, or the smaller of the two middle ones', () => {
    expect(median([30, 10, 20])).toBe(20);
    expect(median([40, 10, 30, 20])).toBe(20);
    expect(median([7])).toBe(7);
    expect(median([])).toBe(0);
  });

  it('orders by value, not as text', () => {
    expect(median([100, 9, 20])).toBe(20);
  });
});

describe('the route tally of a window', () => {
  it('counts every span but takes the median of the first 256 durations', () => {
    expect(MAX_ROUTE_DURATIONS).toBe(256);
    const tally = openRoutes();
    for (let i = 0; i < 300; i += 1) addRouteSpan(tally, '/a', i < 256 ? i : 1_000_000);
    expect(closeRoutes(tally)).toEqual({
      dropped: 0,
      items: [{ route: '/a', count: 300, medianNs: 127 }],
    });
  });

  it('lists 64 templates in first-seen order, drops the next, and still counts a known one', () => {
    expect(MAX_WINDOW_ROUTES).toBe(64);
    const tally = openRoutes();
    for (let i = 0; i < 65; i += 1) addRouteSpan(tally, `/r${String(i)}`, i);
    addRouteSpan(tally, '/r0', 0);
    const { dropped, items } = closeRoutes(tally);
    expect(dropped).toBe(1);
    expect(items.map((item) => item.route)).toEqual(
      Array.from({ length: 64 }, (_, i) => `/r${String(i)}`),
    );
    expect(items[0]).toEqual({ route: '/r0', count: 2, medianNs: 0 });
  });

  it('takes a template of 256 characters and drops a longer one', () => {
    expect(MAX_WINDOW_ROUTE_LENGTH).toBe(256);
    const tally = openRoutes();
    addRouteSpan(tally, 'x'.repeat(256), 1);
    addRouteSpan(tally, 'x'.repeat(257), 1);
    const { dropped, items } = closeRoutes(tally);
    expect(dropped).toBe(1);
    expect(items.map((item) => item.route.length)).toEqual([256]);
  });

  it('saturates its counters', () => {
    const tally = openRoutes();
    addRouteSpan(tally, '/a', 1);
    const entry = tally.routes.get('/a');
    if (entry === undefined) throw new Error('the template was not tallied');
    entry.count = Number.MAX_SAFE_INTEGER;
    tally.dropped = Number.MAX_SAFE_INTEGER;
    addRouteSpan(tally, '/a', 1);
    addRouteSpan(tally, 'x'.repeat(257), 1);
    expect(entry.count).toBe(Number.MAX_SAFE_INTEGER);
    expect(tally.dropped).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('routes on closed windows', () => {
  it('puts spans in the window they arrive in, first and last ones included', async () => {
    const windows = await windowsOf([
      span('/first', 1),
      makeSample(T0),
      span('/a', 10),
      span('/a', 30),
      makeSample(T0 + 1000),
      span('/b', 20),
      span('/last', 5),
    ]);
    expect(windows.map((window) => window.routes)).toEqual([
      {
        dropped: 0,
        items: [
          { route: '/first', count: 1, medianNs: 1 },
          { route: '/a', count: 2, medianNs: 10 },
        ],
      },
      {
        dropped: 0,
        items: [
          { route: '/b', count: 1, medianNs: 20 },
          { route: '/last', count: 1, medianNs: 5 },
        ],
      },
    ]);
  });

  it('keeps spans in their windows however many records are buffered between stages', async () => {
    const records: unknown[] = [];
    for (let i = 0; i < 10; i += 1) {
      records.push(makeSample(T0 + i * 1000));
      for (let n = 0; n < 50; n += 1) records.push(span(`/w${String(i)}`, i));
    }
    const windows = await windowsOf(records);
    expect(windows.map((window) => window.routes?.items)).toEqual(
      Array.from({ length: 10 }, (_, i) => [{ route: `/w${String(i)}`, count: 50, medianNs: i }]),
    );
  });

  it('counts the spans of the followed process only', async () => {
    const windows = await windowsOf([
      { ...makeSample(T0), pid: 1 },
      { ...span('/a', 10), pid: 1 },
      { ...makeSample(T0 + 100), pid: 2 },
      { ...span('/a', 20), pid: 2 },
      { ...makeSample(T0 + 200), pid: 1 },
      { ...span('/a', 30), pid: 1 },
    ]);
    expect(windows.map((window) => window.count)).toEqual([2]);
    expect(windows[0]?.routes?.items[0]?.count).toBe(2);
  });

  it('opens no window for spans alone', async () => {
    expect(await windowsOf([span('/a', 1), span('/a', 2)])).toEqual([]);
  });

  it('adds no key for spans without a template', async () => {
    const [window] = await windowsOf([makeSample(T0), span(undefined, 1)]);
    expect(window).toBeDefined();
    expect(window).not.toHaveProperty('routes');
  });
});
