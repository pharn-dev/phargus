// The Fastify integration: one plugin that hands the agent the matched route template and the errors
// Fastify passes to `onError` hooks. Fastify itself is never imported, not even its types: the
// published declarations must not need them. A no-op when the agent is not running.
import { captureRequestError } from '../agent/capture-error.js';
import { recordRoute } from '../agent/record-route.js';

/** What is read of a Fastify request. */
type MatchedRequest = {
  /** The request the HTTP server emitted. */
  raw: object;
  /** `url` is what the route was declared with, undefined when no route matched. */
  routeOptions: { url?: string };
};

/** What is called on a Fastify instance. */
type HookTarget = {
  addHook(
    name: 'onRequest',
    hook: (request: MatchedRequest, reply: unknown, done: () => void) => void,
  ): unknown;
  addHook(
    name: 'onError',
    hook: (request: MatchedRequest, reply: unknown, error: unknown, done: () => void) => void,
  ): unknown;
};

/**
 * Only the URL the route was declared with is read, with the prefixes of the plugins around it.
 * `url`, `originalUrl` and `params` hold the text of the request, ids included.
 */
function recordRouteOf(request: MatchedRequest): void {
  // Read when the agent asks for it: `reply.callNotFound()` takes the request off its route.
  recordRoute(request.raw, () => request.routeOptions.url);
}

/**
 * Gives each request's span, and the errors recorded during it, the template of the route that
 * matched (`/users/:id`), and reports each error Fastify catches as `captureError` does, in the
 * trace of its request, unless its `statusCode` or `status` is 400 to 499. The response stays the
 * app's. Register it on the root instance, before your hooks, routes and other plugins:
 * `app.register(pharnNodeDiagnosticsPlugin)`.
 */
export function pharnNodeDiagnosticsPlugin(
  instance: object,
  _options: unknown,
  done: () => void,
): void {
  const app = instance as HookTarget;
  app.addHook('onRequest', (request, _reply, next) => {
    recordRouteOf(request);
    next();
  });
  app.addHook('onError', (request, _reply, error, next) => {
    // Again here, so the error line has its route when an earlier `onRequest` hook failed.
    recordRouteOf(request);
    captureRequestError(error, request.raw);
    next();
  });
  done();
}

// Without this mark, which `fastify-plugin` sets too, Fastify gives a plugin a context of its own,
// and the hooks would apply to no route of the app.
Object.assign(pharnNodeDiagnosticsPlugin, { [Symbol.for('skip-override')]: true });
