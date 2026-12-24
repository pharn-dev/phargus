// The NestJS integration: an exception filter that hands the agent the error and the matched route
// template, then lets the filter it wraps answer. NestJS itself is never imported, not even its types:
// the app passes that filter in. A no-op when the agent is not running.
import { captureRequestError } from '../agent/capture-error.js';
import { recordRoute } from '../agent/record-route.js';

/** What is read of a request, on Nest's Express adapter or its Fastify one. */
type MatchedRequest = {
  /** Express: set when a route matches. */
  route?: { path?: unknown };
  /** Fastify: `url` is undefined when no route matched. */
  routeOptions?: { url?: unknown };
  /** Fastify: the request the HTTP server emitted. Express hands on that request itself. */
  raw?: object;
};

/** What is called on Nest's `ArgumentsHost`. */
type ArgumentsHost = {
  getType(): string;
  switchToHttp(): { getRequest(): unknown };
};

/** Nest's `ExceptionFilter`. */
type ExceptionFilter = { catch(exception: unknown, host: ArgumentsHost): unknown };

/**
 * The pattern Nest registered the matched route with: the global prefix, the version and the paths of
 * the controller and the handler. `url`, `originalUrl` and `params` hold the text of the request.
 */
function templateOf(request: MatchedRequest): string | undefined {
  const path = request.routeOptions?.url ?? request.route?.path;
  // Every route of a controller starts with a slash. Under a global prefix, Nest answers an unknown
  // path from an Express route of its own, `*path`.
  return typeof path === 'string' && path.startsWith('/') ? path : undefined;
}

/**
 * Reports each exception Nest passes to `filter` as `captureError` does, unless its status is 400 to
 * 499: in the trace of its request and with the template of the matched route (`/users/:id`) or, where
 * there is no request (outside HTTP), in the current trace. Then `filter` answers: Nest's default one,
 * or your own. Register it before your other global filters:
 * `app.useGlobalFilters(exceptionFilter(new BaseExceptionFilter(app.getHttpAdapter())))`.
 */
export function exceptionFilter<F extends ExceptionFilter>(filter: F): F {
  // `filter` is the prototype, so that Nest finds the types of its `@Catch()` on the new one too.
  return Object.create(filter, {
    catch: {
      value: (exception: unknown, host: ArgumentsHost): unknown => {
        const found = host.getType() === 'http' ? host.switchToHttp().getRequest() : undefined;
        // With no request, an object the agent does not know: the current trace, and no route.
        const request: MatchedRequest = found ?? {};
        // On Fastify, an error of a Nest middleware comes with the server's own request.
        const raw = request.raw ?? request;
        recordRoute(raw, () => templateOf(request));
        captureRequestError(exception, raw);
        return filter.catch(exception, host);
      },
    },
  }) as F;
}
