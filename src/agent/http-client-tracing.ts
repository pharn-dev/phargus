// Spans of the HTTP requests the application sends inside a trace, and the W3C `traceparent` header on
// those that go to an allowed host (CORE-1134). Node publishes a diagnostics channel message for each
// step of a request, for its own HTTP client and for the one behind the global fetch, so nothing is
// patched. The agent opens no connection: it reads the application's request and may add one header.
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { currentTrace, spanIdOf, traceIdOf } from './context.js';
import { otelTracerRegistered } from './otel-api.js';
import { spanPath } from './span-buffer.js';
import type { SpanBuffer } from './span-buffer.js';
import { newSpanId } from './trace-id.js';

export type ClientTracingOptions = {
  /**
   * Comma-separated host names that get the header; `*` is every host, empty is none. An IPv6 address
   * is in brackets (`[::1]`).
   */
  traceparentHosts?: string;
  /** Whether a span records the host and the path (without its query) a request went to. */
  outboundTargets?: boolean;
};

type Outgoing = {
  traceId: string;
  /** The span of the request being served, when there is one. */
  parentSpanId: string | undefined;
  /** Set only when the request carries it in `traceparent`; otherwise the buffer makes one. */
  spanId: string | undefined;
  startTimeMs: number;
  startNs: bigint;
};

type Fields = Record<string, unknown>;

const HEADER = 'traceparent';
const MAX_HOST_CHARS = 256;
/** What a URL puts around an IPv6 address; Node's own client names the address without them. */
const BRACKETS = /^\[|\]$/g;

/** The requests in flight. An entry goes at the first end published: some requests publish two. */
const outgoing = new WeakMap<object, Outgoing>();

let enabled = false;
let bufferOf: () => SpanBuffer;
let allowedHosts: ReadonlySet<string> = new Set();
let recordTargets = false;

function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null;
}

/** A handler that never throws: Node would rethrow it as an uncaught exception of the application. */
function guarded(handle: (request: Fields, message: Fields) => void): (message: unknown) => void {
  return (message) => {
    try {
      if (isObject(message) && isObject(message.request)) {
        handle(message.request, message);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      process.emitWarning(
        `http tracing handler failed: ${reason}`,
        'PharnNodeDiagnosticsTracingWarning',
      );
    }
  };
}

/** Starts the span of a request made inside a trace; undefined outside one. */
function begin(request: object): Outgoing | undefined {
  const trace = currentTrace();
  if (trace === undefined) {
    return undefined;
  }
  const entry: Outgoing = {
    // As an error's: the active OpenTelemetry span's id when there is one, kept on the trace, so the
    // request's own span is written with it too.
    traceId: traceIdOf(trace) ?? trace.traceId,
    parentSpanId: spanIdOf(trace),
    spanId: undefined,
    startTimeMs: Date.now(),
    startNs: process.hrtime.bigint(),
  };
  outgoing.set(request, entry);
  return entry;
}

/** Whether a request to `host` gets the header. OpenTelemetry sends its own when it is there. */
function allowed(host: string): boolean {
  return (allowedHosts.has('*') || allowedHosts.has(host.toLowerCase())) && !otelTracerRegistered();
}

/** Adds the header through `add`, and gives the span the id sent in it. */
function inject(entry: Outgoing, add: (value: string) => void): void {
  const spanId = newSpanId();
  // The sampled flag is always set: Pharn Node Diagnostics keeps every span its buffer has room for.
  add(`00-${entry.traceId}-${spanId}-01`);
  entry.spanId = spanId;
}

/**
 * The host a request is for, without the port. A path that is a whole URL goes to a proxy, which
 * passes the headers on to the host in it. Otherwise Node's own client names the host, the other
 * one an origin. A URL that does not parse names no host, so it matches none.
 */
function hostOf({ path, origin, host }: Fields): string {
  const url = typeof path === 'string' && /^\w+:\/\//.test(path) ? path : origin;
  if (url === undefined) {
    return typeof host === 'string' ? host : '';
  }
  // An origin can be a URL object, which the parser reads as its text.
  return (URL.parse(url as string)?.hostname ?? '').replace(BRACKETS, '');
}

function end(request: Fields, statusCode: number, aborted: boolean): void {
  const entry = outgoing.get(request);
  if (entry === undefined) {
    return;
  }
  outgoing.delete(request);
  const elapsed = Number(process.hrtime.bigint() - entry.startNs);
  const { method, path } = request;
  // A path that does not start with `/` is a whole URL sent to a proxy, or the target of CONNECT.
  const hasPath = recordTargets && typeof path === 'string' && path.startsWith('/');
  bufferOf().record(
    entry.traceId,
    typeof method === 'string' ? method : '',
    hasPath ? spanPath(path) : '',
    statusCode,
    entry.startTimeMs,
    Math.min(Math.max(elapsed, 0), Number.MAX_SAFE_INTEGER),
    aborted,
    entry.parentSpanId,
    undefined,
    entry.spanId,
    recordTargets ? hostOf(request).slice(0, MAX_HOST_CHARS) : '',
  );
}

/** What this file calls on a request of Node's own client. */
type HttpRequest = {
  headersSent: boolean;
  hasHeader(name: string): boolean;
  setHeader(name: string, value: string): void;
};

const onHttpCreated = guarded((request) => {
  const entry = begin(request);
  if (entry === undefined || allowedHosts.size === 0) {
    return;
  }
  const http = request as unknown as HttpRequest;
  // Headers given as an array, and `expect: 100-continue`, are already serialized here.
  if (!http.headersSent && !http.hasHeader(HEADER) && allowed(hostOf(request))) {
    inject(entry, (value) => {
      http.setHeader(HEADER, value);
    });
  }
});

/** Whether a flat `[name, value, name, value, …]` list has the header, in any case. */
function namesHeader(headers: readonly unknown[]): boolean {
  return headers.some(
    (name, i) => i % 2 === 0 && typeof name === 'string' && name.toLowerCase() === HEADER,
  );
}

const onFetchCreated = guarded((request) => {
  const entry = begin(request);
  if (entry === undefined || allowedHosts.size === 0) {
    return;
  }
  const { headers } = request;
  // `addHeader` appends, so a header that is there would be sent twice.
  if (Array.isArray(headers) && !namesHeader(headers) && allowed(hostOf(request))) {
    inject(entry, (value) => {
      (request as { addHeader(name: string, value: string): void }).addHeader(HEADER, value);
    });
  }
});

const onResponse = guarded((request, { response }) => {
  const statusCode = isObject(response) ? response.statusCode : undefined;
  // An informational response (103) comes before the final one.
  if (typeof statusCode === 'number' && statusCode >= 200) {
    end(request, statusCode, false);
  }
});

const onError = guarded((request) => {
  end(request, 0, true);
});

const HANDLERS: readonly (readonly [string, (message: unknown) => void])[] = [
  ['http.client.request.created', onHttpCreated],
  ['http.client.response.finish', onResponse],
  ['http.client.request.error', onError],
  ['undici:request:create', onFetchCreated],
  ['undici:request:headers', onResponse],
  ['undici:request:error', onError],
];

/** Set which hosts get the header and what a span records; an option left out is off. */
export function configureClientTracing(options: ClientTracingOptions): void {
  const names = (options.traceparentHosts ?? '').split(',').map((name) => name.trim());
  allowedHosts = new Set(
    names.filter((name) => name !== '').map((name) => name.toLowerCase().replace(BRACKETS, '')),
  );
  recordTargets = options.outboundTargets ?? false;
}

/** Start tracing outgoing requests into the buffer `buffer` returns at that moment. Idempotent. */
export function enableClientTracing(buffer: () => SpanBuffer): void {
  if (enabled) {
    return;
  }
  bufferOf = buffer;
  for (const [name, handler] of HANDLERS) {
    subscribe(name, handler);
  }
  enabled = true;
}

/** Stop tracing outgoing requests; those in flight get no span. */
export function disableClientTracing(): void {
  if (!enabled) {
    return;
  }
  for (const [name, handler] of HANDLERS) {
    unsubscribe(name, handler);
  }
  enabled = false;
}
