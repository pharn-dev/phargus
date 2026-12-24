import { describe, expect, it } from 'vitest';
import type { SpanRecord } from '../collector/index.js';
import {
  SPAN_KIND_CLIENT,
  SPAN_KIND_SERVER,
  STATUS_CODE_ERROR,
  STATUS_CODE_UNSET,
  toOtlpTraces,
  type OtlpProfile,
  type OtlpSpan,
} from './index.js';

// CORE-1134: spans of outgoing requests as OTLP.

const SERVER: SpanRecord = {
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
const CLIENT: SpanRecord = { ...SERVER, kind: 'client', host: 'api.internal' };
const BARE: SpanRecord = { ...SERVER, kind: 'client', name: 'GET', path: '' };

function convert(span: SpanRecord, profile: OtlpProfile = 'default'): OtlpSpan | undefined {
  return toOtlpTraces(span, { profile }).resourceSpans[0].scopeSpans[0].spans[0];
}

function attributes(span: OtlpSpan | undefined): Record<string, unknown> {
  return Object.fromEntries((span?.attributes ?? []).map(({ key, value }) => [key, value]));
}

describe('otlp traces: client spans', () => {
  it('have the CLIENT kind, and server spans keep SERVER', () => {
    expect(SPAN_KIND_CLIENT).toBe(3);
    expect(convert(CLIENT)?.kind).toBe(SPAN_KIND_CLIENT);
    expect(convert(SERVER)?.kind).toBe(SPAN_KIND_SERVER);
  });

  it('carry the path and the host as server.address, on the default profile', () => {
    expect(convert(CLIENT)?.name).toBe('GET /users');
    expect(attributes(convert(CLIENT))).toEqual({
      'http.request.method': { stringValue: 'GET' },
      'url.path': { stringValue: '/users' },
      'server.address': { stringValue: 'api.internal' },
      'http.response.status_code': { intValue: '200' },
    });
  });

  it('carry neither when the agent recorded no target', () => {
    expect(convert(BARE)?.name).toBe('GET');
    expect(Object.keys(attributes(convert(BARE)))).toEqual([
      'http.request.method',
      'http.response.status_code',
    ]);
  });

  it('carry neither on the metadata profile, whatever the line holds', () => {
    const span = convert(CLIENT, 'metadata');
    expect(span?.kind).toBe(SPAN_KIND_CLIENT);
    expect(span?.name).toBe('GET');
    expect(Object.keys(attributes(span))).toEqual([
      'http.request.method',
      'http.response.status_code',
    ]);
  });

  it('are an error from status 400 up, where a server span is one from 500', () => {
    const status = (span: SpanRecord, statusCode: number): number | undefined =>
      convert({ ...span, statusCode })?.status.code;
    for (const [code, client, server] of [
      [399, STATUS_CODE_UNSET, STATUS_CODE_UNSET],
      [400, STATUS_CODE_ERROR, STATUS_CODE_UNSET],
      [404, STATUS_CODE_ERROR, STATUS_CODE_UNSET],
      [500, STATUS_CODE_ERROR, STATUS_CODE_ERROR],
    ] as const) {
      expect(status(CLIENT, code), `client ${String(code)}`).toBe(client);
      expect(status(SERVER, code), `server ${String(code)}`).toBe(server);
    }
    expect(convert({ ...CLIENT, statusCode: 0, aborted: true })?.status.code).toBe(
      STATUS_CODE_ERROR,
    );
  });

  it('keep url.path on a server span whose path is empty', () => {
    expect(attributes(convert({ ...SERVER, path: '' }))).toHaveProperty(['url.path']);
  });
});
