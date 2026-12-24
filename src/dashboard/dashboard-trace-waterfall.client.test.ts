import { describe, expect, it } from 'vitest';
import { buildWaterfall } from './ui/waterfall-model.js';

// CORE-1134: spans of outgoing requests in the waterfall.

const TRACE_ID = 'c'.repeat(32);

function span(spanId: string, extra: Record<string, unknown> = {}): unknown {
  return {
    type: 'span',
    traceId: TRACE_ID,
    spanId,
    name: 'GET /users',
    method: 'GET',
    path: '/users',
    statusCode: 200,
    startTimeMs: 1_700_000_000_000,
    durationNs: 5_000_000,
    ...extra,
  };
}

function labels(spans: unknown[]): string[] {
  return (buildWaterfall(spans, 5).traces[0]?.rows ?? []).map((row) => row.label);
}

describe('dashboard trace waterfall: client spans', () => {
  it('are marked with an arrow and name the host and path when they have them', () => {
    expect(labels([span('1', { kind: 'client', host: 'api.internal' })])).toEqual([
      '→ GET api.internal/users 200 5.0 ms',
    ]);
    expect(labels([span('1', { kind: 'client', path: '', host: 'api.internal' })])).toEqual([
      '→ GET api.internal 200 5.0 ms',
    ]);
  });

  it('have no double space without a target', () => {
    expect(labels([span('1', { kind: 'client', path: '' })])).toEqual(['→ GET 200 5.0 ms']);
  });

  it('come after the server span that started in the same millisecond', () => {
    expect(labels([span('1', { kind: 'client' }), span('2')])).toEqual([
      'GET /users 200 5.0 ms',
      '→ GET /users 200 5.0 ms',
    ]);
  });

  it('are an error from status 400, a server span from 500', () => {
    const isError = (extra: Record<string, unknown>): boolean | undefined =>
      buildWaterfall([span('1', extra)], 5).traces[0]?.rows[0]?.isError;
    expect(isError({ kind: 'client', statusCode: 399 })).toBe(false);
    expect(isError({ kind: 'client', statusCode: 400 })).toBe(true);
    expect(isError({ statusCode: 499 })).toBe(false);
    expect(isError({ statusCode: 500 })).toBe(true);
  });
});
