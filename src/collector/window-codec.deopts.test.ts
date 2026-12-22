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

const fn = { name: 'addNumbers', count: 2, reason: 'not a Smi' };
const deopts = { count: 5, dropped: 1, functions: [fn, { name: 'b', count: 2, reason: '' }] };

describe('window codec — deopts', () => {
  it('round-trips a window with deopts', () => {
    const window: AggregatedWindow = { ...base, deopts };
    expect(parseWindowLine(serializeWindow(window))).toEqual(window);
  });

  it('keeps an absent field absent', () => {
    expect(parseWindowLine(serializeWindow(base))).not.toHaveProperty('deopts');
  });

  it('accepts the bounds: every deopt dropped, five functions, 256 characters', () => {
    const long = 'x'.repeat(256);
    for (const value of [
      { count: 3, dropped: 3, functions: [] },
      {
        count: 5,
        dropped: 0,
        functions: Array.from({ length: 5 }, () => ({ name: long, count: 1, reason: long })),
      },
    ]) {
      const line = JSON.stringify({ ...base, deopts: value });
      expect(parseWindowLine(line)?.deopts).toEqual(value);
    }
  });

  it('drops unknown keys', () => {
    const line = JSON.stringify({
      ...base,
      deopts: { ...deopts, functions: [{ ...fn, extra: 1 }], extra: 1 },
    });
    expect(parseWindowLine(line)?.deopts).toEqual({ ...deopts, functions: [fn] });
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['an array', []],
    ['no count', { dropped: 0, functions: [] }],
    ['a zero count', { count: 0, dropped: 0, functions: [] }],
    ['a fractional count', { count: 1.5, dropped: 0, functions: [] }],
    ['no dropped', { count: 1, functions: [] }],
    ['a negative dropped', { count: 1, dropped: -1, functions: [] }],
    ['dropped above count', { count: 1, dropped: 2, functions: [] }],
    ['no functions', { count: 1, dropped: 0 }],
    ['functions that are not a list', { count: 1, dropped: 0, functions: {} }],
    ['six functions', { count: 6, dropped: 0, functions: Array.from({ length: 6 }, () => fn) }],
    ['a function that is not an object', { ...deopts, functions: ['add'] }],
    ['a numeric name', { ...deopts, functions: [{ ...fn, name: 1 }] }],
    ['a name over 256 characters', { ...deopts, functions: [{ ...fn, name: 'x'.repeat(257) }] }],
    ['no reason', { ...deopts, functions: [{ name: 'a', count: 1 }] }],
    [
      'a reason over 256 characters',
      { ...deopts, functions: [{ ...fn, reason: 'x'.repeat(257) }] },
    ],
    ['a function count of zero', { ...deopts, functions: [{ ...fn, count: 0 }] }],
  ])('rejects a line whose deopts is %s', (_name, value) => {
    expect(parseWindowLine(JSON.stringify({ ...base, deopts: value }))).toBeUndefined();
  });
});
