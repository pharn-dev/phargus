import { describe, expect, it } from 'vitest';
import { createSpanBuffer } from '../agent/span-buffer.js';
import { MAX_SPAN_STRING_LENGTH, classifyRecord, parseSpanRecord } from './record-guard.js';

// CORE-1134: spans of outgoing requests through the collector's record guard.

const SPAN = {
  type: 'span',
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  spanId: 'b7ad6b7169203331',
  name: 'GET /users',
  method: 'GET',
  path: '/users',
  statusCode: 200,
  startTimeMs: 1_700_000_000_123,
  durationNs: 1_000_000,
};

describe('collector record guard: client spans', () => {
  it('keeps kind and host, and adds neither to a span without them', () => {
    const client = { ...SPAN, kind: 'client', host: 'api.internal' };
    expect(parseSpanRecord(client)).toEqual(client);
    expect(parseSpanRecord({ ...SPAN, kind: 'client' })).toEqual({ ...SPAN, kind: 'client' });
    expect(parseSpanRecord(SPAN)).toEqual(SPAN);
  });

  it('rejects another kind and a host that is not a string', () => {
    for (const extra of [{ kind: 'server' }, { kind: 3 }, { kind: null }, { host: 7 }]) {
      expect(classifyRecord({ ...SPAN, ...extra }), JSON.stringify(extra)).toBe('malformed');
    }
  });

  it('cuts a long host like the other strings', () => {
    const host = 'h'.repeat(5000);
    expect(parseSpanRecord({ ...SPAN, kind: 'client', host })?.host).toBe(
      host.slice(0, MAX_SPAN_STRING_LENGTH),
    );
  });

  it('accepts what the agent writes, with and without a target', () => {
    const buffer = createSpanBuffer(2);
    const none = undefined;
    buffer.record(SPAN.traceId, 'GET', '/a', 200, 1, 2, false, none, none, SPAN.spanId, 'api');
    buffer.record(SPAN.traceId, 'GET', '', 0, 1, 2, true, SPAN.spanId, none, none, '');
    for (const span of buffer.drain().spans) {
      const line = JSON.parse(JSON.stringify({ type: 'span', pid: 1, ...span })) as unknown;
      expect(parseSpanRecord(line)).toEqual(line);
    }
  });
});
