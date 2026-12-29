import { channel } from 'node:diagnostics_channel';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runInTrace, type TraceStore } from './context.js';
import { configureClientTracing } from './http-client-tracing.js';
import { disable, drainSpans, enable } from './http-tracing.js';

// CORE-1134: outgoing requests beside an OpenTelemetry tracer provider, which sends its own header.

const API_KEY = Symbol.for('opentelemetry.js.api.1');
const OTEL_ID = '0af7651916cd43dd8448eb211c80319c';
const OWN_ID = 'a'.repeat(32);

const globals = globalThis as { [API_KEY]?: unknown };
const original = Object.getOwnPropertyDescriptor(globalThis, API_KEY);

let headers: string[] = [];
let store: TraceStore;

/** One request of each client, as the clients publish them. */
const REQUESTS = [
  [
    'http.client.request.created',
    'http.client.response.finish',
    {
      method: 'GET',
      host: 'api.internal',
      path: '/',
      headersSent: false,
      hasHeader: () => false,
      setHeader: (_name: string, value: string) => headers.push(value),
    },
  ],
  [
    'undici:request:create',
    'undici:request:headers',
    {
      method: 'GET',
      origin: 'http://api.internal',
      path: '/',
      headers: [],
      addHeader: (_name: string, value: string) => headers.push(value),
    },
  ],
] as const;

/** Sends both requests in `store`; returns the trace ids of their spans. */
function sendBoth(): string[] {
  runInTrace(store, () => {
    for (const [created, answered, request] of REQUESTS) {
      channel(created).publish({ request });
      channel(answered).publish({ request, response: { statusCode: 200 } });
    }
  });
  return drainSpans().spans.map((span) => span.traceId);
}

beforeAll(() => {
  enable();
  configureClientTracing({ traceparentHosts: '*' });
});

beforeEach(() => {
  headers = [];
  store = { traceId: OWN_ID, route: undefined, spanId: null };
});

afterEach(() => {
  delete globals[API_KEY];
  if (original !== undefined) {
    Object.defineProperty(globalThis, API_KEY, original);
  }
});

afterAll(() => {
  disable();
  configureClientTracing({});
});

describe('outgoing requests beside OpenTelemetry', () => {
  it('carry the header of Pharn Node Diagnostics while no tracer provider is registered', () => {
    globals[API_KEY] = {};
    expect(sendBoth()).toEqual([OWN_ID, OWN_ID]);
    expect(headers).toHaveLength(2);
  });

  it('carry no header of Pharn Node Diagnostics once one is, although every host is allowed', () => {
    globals[API_KEY] = { trace: {} };
    expect(sendBoth()).toEqual([OWN_ID, OWN_ID]);
    expect(headers).toEqual([]);
  });

  it('have spans with the active OpenTelemetry trace id, which the request’s own span takes too', () => {
    const span = { spanContext: () => ({ traceId: OTEL_ID }) };
    globals[API_KEY] = { trace: {}, context: { active: () => ({ getValue: () => span }) } };
    expect(sendBoth()).toEqual([OTEL_ID, OTEL_ID]);
    expect(store.traceId).toBe(OTEL_ID);
  });
});
