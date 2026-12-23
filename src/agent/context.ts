// The single importer of `node:async_hooks` in the agent (ARCHITECTURE.md).
import { AsyncLocalStorage } from 'node:async_hooks';
import { newTraceId } from './trace-id.js';

/** Longest route template kept, in UTF-16 code units; longer ones are cut. */
export const MAX_ROUTE_LENGTH = 256;

/** Reads the matched route template when it is needed; undefined when no route matched. */
export type RouteSource = () => string | undefined;

/** What one trace (an HTTP request, or a `runWithTrace` call) carries through its async work. */
export type TraceStore = {
  readonly traceId: string;
  /** The integration's source until the span is written, then the template itself. */
  route: RouteSource | string | undefined;
};

const storage = new AsyncLocalStorage<TraceStore>();

// Node 24's `disable()` clears the store only in the current context, so a context created
// earlier (a request in flight) would still see its trace; this flag hides it everywhere.
let active = true;

function run<T>(store: TraceStore, fn: () => T): T {
  active = true;
  return storage.run(store, fn);
}

/** The trace id of the current async context, or undefined outside any trace. */
export function currentTraceId(): string | undefined {
  return currentTrace()?.traceId;
}

/** The current trace, or undefined outside any trace. */
export function currentTrace(): TraceStore | undefined {
  return active ? storage.getStore() : undefined;
}

/** The route template of `store`: a non-empty string of at most MAX_ROUTE_LENGTH, or undefined. */
function readRoute(store: TraceStore): string | undefined {
  try {
    const route: unknown = typeof store.route === 'function' ? store.route() : store.route;
    return typeof route === 'string' && route !== '' ? route.slice(0, MAX_ROUTE_LENGTH) : undefined;
  } catch {
    // The source is an integration's code reading a framework's object: a failure means no route.
    return undefined;
  }
}

/** The route template recorded in the current trace, if any. */
export function currentRoute(): string | undefined {
  const store = currentTrace();
  return store === undefined ? undefined : readRoute(store);
}

/** Set where the current trace reads its route template from; does nothing outside a trace. */
export function setCurrentRoute(source: RouteSource): void {
  const store = currentTrace();
  if (store !== undefined) {
    store.route = source;
  }
}

/**
 * The route template of a trace whose span is being written. Keeps the string in place of the
 * source, which holds the framework's request: async work that outlives the request (a pooled
 * connection it opened) keeps the store alive, and must not keep the request with it.
 */
export function settleRoute(store: TraceStore): string | undefined {
  const route = readRoute(store);
  store.route = route;
  return route;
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
