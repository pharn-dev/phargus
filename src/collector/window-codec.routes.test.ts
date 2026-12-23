import { describe, expect, it } from 'vitest';
import { parseWindowLine, serializeWindow } from './window-codec.js';
import type { AggregatedWindow } from './window.js';

const base: AggregatedWindow = {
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

const item = { route: '/orders/:id', count: 3, medianNs: 10_000_000 };
const routes = { dropped: 2, items: [item, { route: '/', count: 1, medianNs: 0 }] };

describe('window codec — routes', () => {
  it('round-trips a window with routes', () => {
    const window: AggregatedWindow = { ...base, routes };
    expect(parseWindowLine(serializeWindow(window))).toEqual(window);
  });

  it('keeps an absent field absent', () => {
    expect(parseWindowLine(serializeWindow(base))).not.toHaveProperty('routes');
  });

  it('accepts the bounds: every span dropped, 64 routes of 256 characters', () => {
    for (const value of [
      { dropped: 3, items: [] },
      {
        dropped: 0,
        items: Array.from({ length: 64 }, (_, i) => ({
          ...item,
          route: String(i).padEnd(256, 'x'),
        })),
      },
    ]) {
      const line = JSON.stringify({ ...base, routes: value });
      expect(parseWindowLine(line)?.routes).toEqual(value);
    }
  });

  it('drops unknown keys', () => {
    const line = JSON.stringify({
      ...base,
      routes: { dropped: 0, items: [{ ...item, path: '/orders/17' }], extra: 1 },
    });
    expect(parseWindowLine(line)?.routes).toEqual({ dropped: 0, items: [item] });
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an array', []],
    ['no dropped', { items: [] }],
    ['a negative dropped', { dropped: -1, items: [] }],
    ['a fractional dropped', { dropped: 0.5, items: [] }],
    ['no items', { dropped: 0 }],
    ['items that are not a list', { dropped: 0, items: {} }],
    [
      '65 items',
      {
        dropped: 0,
        items: Array.from({ length: 65 }, (_, i) => ({ ...item, route: `/r${String(i)}` })),
      },
    ],
    ['a route listed twice', { dropped: 0, items: [item, item] }],
    ['an item that is not an object', { dropped: 0, items: ['/a'] }],
    ['a numeric route', { dropped: 0, items: [{ ...item, route: 1 }] }],
    ['a route over 256 characters', { dropped: 0, items: [{ ...item, route: 'x'.repeat(257) }] }],
    ['a count of zero', { dropped: 0, items: [{ ...item, count: 0 }] }],
    ['no count', { dropped: 0, items: [{ route: '/a', medianNs: 1 }] }],
    ['a negative median', { dropped: 0, items: [{ ...item, medianNs: -1 }] }],
    ['a fractional median', { dropped: 0, items: [{ ...item, medianNs: 1.5 }] }],
    ['no median', { dropped: 0, items: [{ route: '/a', count: 1 }] }],
  ])('rejects a line whose routes is %s', (_name, value) => {
    expect(parseWindowLine(JSON.stringify({ ...base, routes: value }))).toBeUndefined();
  });
});
