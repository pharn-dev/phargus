// The single importer of `node:async_hooks` in the agent (ARCHITECTURE.md).
import { AsyncLocalStorage } from 'node:async_hooks';
import { activeOtelTraceId } from './otel-api.js';
import { newSpanId, newTraceId } from './trace-id.js';

/** Longest route template kept, in UTF-16 code units; longer ones are cut. */
export const MAX_ROUTE_LENGTH = 256;

/** Reads the matched route template when it is needed; undefined when no route matched. */
export type RouteSource = () => string | undefined;

/** What one trace (an HTTP request, or a `runWithTrace` call) carries through its async work. */
export type TraceStore = {
  /** `traceIdOf` replaces it with the id of the OpenTelemetry span the trace runs in. */
  traceId: string;
  /**
   * A request's route: the integration's source until the span is written, then the template itself.
   * Only the HTTP tracer sets it. A source that came with its request is set only while that request
   * is in flight, because it holds the framework's request; one that came without holds nothing of it.
   */
  route: RouteSource | string | undefined;
  /**
   * The id of the request's own span, which the spans of its outgoing requests name as their parent.
   * `null`: a span will be written and nothing has read its id yet. Undefined: there is no span to
   * name (`runWithTrace`, or a span already written with an id nothing had read).
   */
  spanId?: string | null | undefined;
};

const storage = new AsyncLocalStorage<TraceStore>();

// Node 24's `disable()` clears the store only in the current context, so a context created
// earlier (a request in flight) would still see its trace; this flag hides it everywhere.
let active = true;

function run<T>(store: TraceStore, fn: () => T): T {
  active = true;
  return storage.run(store, fn);
}

/**
 * The trace id of the current async context: the active OpenTelemetry span's when there is one
 * (CORE-1133), else Pharn Node Diagnostics' own, or undefined outside any trace.
 */
export function currentTraceId(): string | undefined {
  return traceIdOf(currentTrace());
}

/**
 * The trace id to report for `trace`: the active OpenTelemetry span's when there is one, else
 * `trace`'s own. That span belongs to the async context, so it is not used while another trace is the
 * current one. It is used while none is: a listener on `req` can run outside Pharn Node Diagnostics' context, and
 * OpenTelemetry binds its own to `req`.
 */
export function traceIdOf(trace: TraceStore | undefined): string | undefined {
  const current = currentTrace();
  const otel = current === undefined || current === trace ? activeOtelTraceId() : undefined;
  if (otel === undefined) {
    return trace?.traceId;
  }
  if (trace !== undefined) {
    // Kept, so an error and the request's Pharn Node Diagnostics span share an id when Pharn Node Diagnostics' spans are written
    // next to OpenTelemetry's (`spansWithOtel`).
    trace.traceId = otel;
  }
  return otel;
}

/** The current trace, or undefined outside any trace. */
export function currentTrace(): TraceStore | undefined {
  return active ? storage.getStore() : undefined;
}

/** The route template of `store`: a non-empty string of at most MAX_ROUTE_LENGTH, or undefined. */
export function routeOf(store: TraceStore | undefined): string | undefined {
  try {
    const route: unknown = typeof store?.route === 'function' ? store.route() : store?.route;
    return typeof route === 'string' && route !== '' ? route.slice(0, MAX_ROUTE_LENGTH) : undefined;
  } catch {
    // The source is an integration's code reading a framework's object: a failure means no route.
    return undefined;
  }
}

/** The route template recorded in the current trace, if any. */
export function currentRoute(): string | undefined {
  return routeOf(currentTrace());
}

/**
 * The route template of a trace whose span is being written. Keeps the string in place of the
 * source, which holds the framework's request: async work that outlives the request (a pooled
 * connection it opened) keeps the store alive, and must not keep the request with it.
 */
export function settleRoute(store: TraceStore): string | undefined {
  const route = routeOf(store);
  store.route = route;
  return route;
}

/** The id of `store`'s own span, made on the first call; undefined when it has none. */
export function spanIdOf(store: TraceStore): string | undefined {
  store.spanId = store.spanId === null ? newSpanId() : store.spanId;
  return store.spanId;
}

/**
 * The id to write the request's span with, or undefined when nothing read one: the span buffer then
 * makes one that is not kept here, so an outgoing request made later has no span to name.
 */
export function settleSpanId(store: TraceStore): string | undefined {
  const id = store.spanId ?? undefined;
  store.spanId = id;
  return id;
}

/** Run `fn` inside a fresh trace context; async continuations of `fn` keep the same id. */
export function runWithTrace<T>(fn: () => T): T {
  return run({ traceId: newTraceId(), route: undefined }, fn);
}

/**
 * Internal: switch the trace context off (HTTP tracer's `disable()` only). `currentTraceId()` is
 * undefined everywhere, and on Node 22 the storage's async hooks are removed. The next run re-enables
 * it, as `AsyncLocalStorage.run()` does.
 */
export function disableTraceContext(): void {
  active = false;
  storage.disable();
}

/**
 * Internal: run `fn` inside the trace `store` (HTTP tracer only). Scoped with `run`, never
 * `enterWith`: an entered context leaks into async resources that outlive the request (a
 * keep-alive socket's parser on Node 22), so a later request would inherit a stale trace.
 */
export function runInTrace<T>(store: TraceStore, fn: () => T): T {
  return run(store, fn);
}
