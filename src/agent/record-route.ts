// `recordRoute`: how a framework integration (`src/express`, `src/fastify`) tells the agent which
// route template answered a request. Internal to this package. The agent itself knows no framework.
import type { RouteSource } from './context.js';

// On globalThis, so an integration loaded through the other module format (`require` next to an
// `import`) reaches the agent the first copy started, as `captureError` does.
const SINK_KEY = Symbol.for('pharn-node-diagnostics.recordRoute');

type Sink = (request: object | undefined, source: RouteSource) => void;
type SinkGlobal = { [SINK_KEY]?: Sink };

/**
 * Tell the agent how to read a request's route template. The contract for an integration:
 *
 * - Call it early: a middleware or hook that runs before the route's handler.
 * - `request` is the object the HTTP server emitted; any async context works. A framework that hands
 *   over no such object (Next.js) passes undefined, which means the request of the current async
 *   context. `source` must then hold nothing of the request: it may be kept after the span is written.
 * - `source` runs later, when the request's span or an error line is written, so it may read
 *   something the router has not set yet. It returns undefined when no route matched.
 * - `source` returns only the pattern the developer declared (`/users/:id`), never text taken from
 *   the request: a path holds ids and other user data.
 * - Call it before `captureRequestError`, so the error line carries the template too.
 *
 * Never throws. Does nothing while the agent is not running, once the span of the `request` passed is
 * written, or, without a `request`, outside any trace.
 */
export function recordRoute(request: object | undefined, source: RouteSource): void {
  try {
    const sink = (globalThis as SinkGlobal)[SINK_KEY];
    if (typeof sink === 'function') {
      sink(request, source);
    }
  } catch {
    // recordRoute is called on the request path: it must never throw into the application.
  }
}

/** Internal: where recordRoute sends sources; undefined makes it a no-op again. */
export function setRecordRouteSink(sink: Sink | undefined): void {
  const g = globalThis as SinkGlobal;
  if (sink === undefined) {
    delete g[SINK_KEY];
  } else {
    g[SINK_KEY] = sink;
  }
}
