// The Express integration: two middlewares that hand the agent the matched route template and the
// errors passed to `next(err)`. Express itself is never imported, not even its types: the published
// declarations must not need them. A no-op when the agent is not running.
import { captureRequestError } from '../agent/capture-error.js';
import { recordRoute } from '../agent/record-route.js';

/** What is read of an Express request: `route` is set when a route matches, and never cleared. */
type MatchedRequest = { route?: { path?: unknown } };

/** What a route is declared with: a string, a regular expression, or an array of them. */
function isPattern(path: unknown): boolean {
  return (
    typeof path === 'string' ||
    path instanceof RegExp ||
    (Array.isArray(path) && path.every(isPattern))
  );
}

/**
 * Only the pattern the route was declared with is read. `baseUrl`, `url`, `originalUrl` and `params`
 * hold the text of the request, ids included, so the mount path of a router is left out.
 */
function recordRouteOf(request: object): void {
  recordRoute(request, () => {
    const path = (request as MatchedRequest).route?.path;
    // Express matches the same requests for an empty path as for '/'.
    return isPattern(path) ? String(path) || '/' : undefined;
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
 * Reports an error a route threw, rejected with or passed to `next(err)` as `captureError` does, in
 * the trace of its request, unless its `status` or `statusCode` is 400 to 499. Then passes it on
 * unchanged, so the response stays the app's (or Express's default one). Register it after the routes
 * and before the app's own error middleware: `app.use(errorMiddleware)`.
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
  captureRequestError(error, request);
  next(error);
}
