import { afterEach, describe, expect, it } from 'vitest';
import {
  currentTrace,
  runInTrace,
  runWithTrace,
  settleSpanId,
  spanIdOf,
  type TraceStore,
} from './context.js';

// CORE-1134: the span id an outgoing request's span names as its parent.

const SPAN_ID = /^[0-9a-f]{16}$/;

function requestTrace(): TraceStore {
  return { traceId: 'a'.repeat(32), route: undefined, spanId: null };
}

let seen: TraceStore | undefined;
afterEach(() => {
  seen = undefined;
});

describe('the span id of a trace', () => {
  it('is made on the first read of a request’s trace, and its span is written with it', () => {
    const store = requestTrace();
    const id = runInTrace(store, () => spanIdOf(store));
    expect(id).toMatch(SPAN_ID);
    expect(spanIdOf(store)).toBe(id);
    expect(settleSpanId(store)).toBe(id);
    // The written span has this id, so a later outgoing request can still name it.
    expect(spanIdOf(store)).toBe(id);
  });

  it('is never made for a request that made no outgoing request before its span was written', () => {
    const store = requestTrace();
    expect(settleSpanId(store)).toBeUndefined();
    expect(spanIdOf(store)).toBeUndefined();
  });

  it('does not exist in runWithTrace, which writes no span', () => {
    runWithTrace(() => {
      seen = currentTrace();
    });
    expect(seen).toBeDefined();
    expect(spanIdOf(seen as TraceStore)).toBeUndefined();
  });
});
