// The Express integration: two middlewares that hand the agent the matched route template and the
// errors passed to `next(err)`. Express itself is never imported, not even its types: the published
// declarations must not need them. A no-op when the agent is not running.
import { captureError } from '../agent/capture-error.js';
import { recordRoute } from '../agent/record-route.js';

/** What is read of an Express request: `route` is set when a route matches, and never cleared. */
type MatchedRequest = { route?: { path?: string | RegExp | (string | RegExp)[] } };

/**
 * Only the pattern the route was declared with is read. `baseUrl`, `url`, `originalUrl` and `params`
 * hold the text of the request, ids included, so the mount path of a router is left out.
 */
function recordRouteOf(request: object): void {
  recordRoute(() => {
    const path = (request as MatchedRequest).route?.path;
    return path === undefined ? undefined : String(path);
  });
}

/**
 * Gives each request's span, and the errors recorded during it, the template of the route that
 * matched (`/users/:id`). Register it before the routes: `app.use(requestMiddleware)`.
 */
export function requestMiddleware(request: object, _response: unknown, next: () => void): void {
  recordRouteOf(request);
  next();
}

/**
 * Hands an error a route threw, rejected with or passed to `next(err)` to `captureError`, then passes
 * it on unchanged, so the response stays the app's (or Express's default 500). Register it after the
 * routes and before the app's own error middleware: `app.use(errorMiddleware)`.
 * Express recognizes an error middleware by its four parameters.
 */
export function errorMiddleware(
  error: unknown,
  request: object,
  _response: unknown,
  next: (error?: unknown) => void,
): void {
  // Again here, so the error line has its route when `requestMiddleware` is not registered.
  recordRouteOf(request);
  captureError(error);
  next(error);
}
