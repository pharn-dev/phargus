import { describe, expect, it } from 'vitest';
import { createSpanBuffer, spanPath } from './span-buffer.js';

// CORE-1134: spans of outgoing requests in the span buffer.

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_ID = '00f067aa0ba902b7';
const SPAN_ID = 'b7ad6b7169203331';

describe('span buffer: client spans', () => {
  it('drains a client span with the id, kind and host it was given', () => {
    const buffer = createSpanBuffer(2);
    buffer.record(
      TRACE_ID,
      'GET',
      '/users',
      200,
      5,
      6,
      false,
      PARENT_ID,
      undefined,
      SPAN_ID,
      'api.internal',
    );
    expect(buffer.drain().spans).toEqual([
      {
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        parentSpanId: PARENT_ID,
        name: 'GET /users',
        method: 'GET',
        path: '/users',
        statusCode: 200,
        startTimeMs: 5,
        durationNs: 6,
        kind: 'client',
        host: 'api.internal',
      },
    ]);
  });

  it('names a client span without a target by its method, and writes no host key', () => {
    const buffer = createSpanBuffer(1);
    const none = undefined;
    buffer.record(TRACE_ID, 'POST', '', 201, 5, 6, false, none, none, none, '');
    const [span] = buffer.drain().spans;
    expect(span).toMatchObject({ name: 'POST', path: '', kind: 'client' });
    expect(span?.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(Object.hasOwn(span ?? {}, 'host')).toBe(false);
  });

  it('writes no kind or host key on a server span in a slot a client span used', () => {
    const buffer = createSpanBuffer(1);
    const none = undefined;
    buffer.record(TRACE_ID, 'GET', '/a', 200, 5, 6, false, none, none, SPAN_ID, 'api.internal');
    buffer.record(TRACE_ID, 'GET', '/b', 200, 5, 6);
    const { spans, dropped } = buffer.drain();
    expect(dropped).toBe(1);
    expect(spans[0]?.spanId).not.toBe(SPAN_ID);
    expect(Object.keys(spans[0] ?? {})).not.toEqual(expect.arrayContaining(['kind']));
    expect(Object.keys(spans[0] ?? {})).not.toEqual(expect.arrayContaining(['host']));
  });
});

describe('spanPath', () => {
  it('cuts the query and keeps at most 256 characters', () => {
    expect(spanPath('/users?email=a@b.c')).toBe('/users');
    expect(spanPath('/users')).toBe('/users');
    expect(spanPath('')).toBe('');
    expect(spanPath(`/${'a'.repeat(300)}?x=1`)).toBe(`/${'a'.repeat(255)}`);
  });
});
