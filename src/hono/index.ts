// The Hono integration: a handler for `app.onError` that hands the agent the error and the matched
// route template, then answers as the app would without it. Hono itself is never imported, not even
// its types: the app passes in `routePath` from `hono/route`. A no-op when the agent is not running.
import { captureError, captureRequestError } from '../agent/capture-error.js';
import { recordRoute } from '../agent/record-route.js';

/** What is read of a Hono context, and the two methods Hono's default error answer is built with. */
type HonoContext = {
  /** `@hono/node-server` puts the request the HTTP server emitted here, as `incoming`. */
  env: unknown;
  req: { routeIndex: number };
  newResponse(body: Response['body'], init: Response): Response;
  text(text: string, status: 500): Response;
};

/** An `HTTPException`, or any error that brings its own response. */
type ResponseError = Error & { getResponse(): Response };

/** Hono's default error handler. Hono does not export it; the tests compare the two answers. */
function defaultHandler(error: Error | ResponseError, c: HonoContext): Response {
  if ('getResponse' in error) {
    const response = error.getResponse();
    return c.newResponse(response.body, response);
  }
  console.error(error);
  return c.text('Internal Server Error', 500);
}

/**
 * Reports each error Hono passes to `app.onError` as `captureError` does, in the trace of its request
 * and with the template of the matched route (`/posts/:id`), unless its `status` is 400 to 499, then
 * answers with `handler`, or as Hono
 * does by default: `app.onError(errorHandler(routePath, handler))`, `routePath` being the one of
 * `hono/route`.
 */
export function errorHandler<E extends Error, C extends HonoContext>(
  routePath: (c: never, index?: number) => string,
  handler: (error: E, c: C) => Response | Promise<Response> = defaultHandler,
): (error: E, c: C) => Response | Promise<Response> {
  return (error, c) => {
    const request = (c.env as { incoming?: object } | undefined)?.incoming;
    if (request === undefined) {
      captureError(error);
    } else {
      // Read now: Hono 5 sets it back to the middleware around the handler before the span is written.
      const { routeIndex } = c.req;
      recordRoute(request, () => {
        // The route that threw, or, when that is a middleware pattern (`/api/*`), the first after it
        // that is not. Past the last route `routePath` gives '', which the agent takes for no route.
        // Bounded: Hono before 4.9.9 ignores the index and would give the same pattern forever.
        for (let index = routeIndex; index < routeIndex + 100; index += 1) {
          const path = routePath(c as never, index);
          if (!path.endsWith('*')) {
            return path;
          }
        }
        return undefined;
      });
      captureRequestError(error, request);
    }
    return handler(error, c);
  };
}
