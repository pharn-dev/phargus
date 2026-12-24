import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseRetryAfter } from './http-response.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('parseRetryAfter', () => {
  it('reads seconds as ms, without reading the clock', () => {
    const now = vi.spyOn(Date, 'now');
    expect(parseRetryAfter('0')).toBe(0);
    expect(parseRetryAfter('120')).toBe(120_000);
    expect(now).not.toHaveBeenCalled();
    now.mockRestore();
  });

  it('reads an HTTP date as the time until it, 0 when it has passed', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1, 12, 0, 0) });
    expect(parseRetryAfter('Thu, 01 Jan 2026 12:00:30 GMT')).toBe(30_000);
    expect(parseRetryAfter('Thu, 01 Jan 2026 11:59:30 GMT')).toBe(0);
  });

  it('ignores white space around the value', () => {
    expect(parseRetryAfter(' 120 ')).toBe(120_000);
    expect(parseRetryAfter('   ')).toBeUndefined();
  });

  it('is undefined for a missing value and for one it cannot read', () => {
    for (const value of [null, '', 'soon', '1.5 minutes']) {
      expect(parseRetryAfter(value)).toBeUndefined();
    }
  });
});
