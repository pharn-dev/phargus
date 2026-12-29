// The Next.js integration: the body of the app's `onRequestError` hook. It hands the agent the error
// Next.js caught and the route template. Next.js itself is never imported, not even its types. A no-op
// when the agent is not running.
import { captureError } from '../agent/capture-error.js';
import { recordRoute } from '../agent/record-route.js';

/**
 * The route template in `context.routePath`, which names files of the app, never the path requested.
 * It is usually the route (`/blog/[slug]`), but for an App Router revalidation or a failed prerender
 * it can be the file's entry, `/(shop)/blog/[slug]/page`: the route groups, the parallel slots and the
 * last `/page` or `/route` are taken off. A folder of the app named `page` or `route` at the end of an
 * App Router route goes with them. An intercepting segment (`(.)photo`) stays.
 */
function routeTemplateOf(context: unknown): string | undefined {
  const { routePath, routerKind } = (context ?? {}) as {
    routePath?: unknown;
    routerKind?: unknown;
  };
  if (typeof routePath !== 'string' || !routePath.startsWith('/')) return undefined;
  if (routerKind !== 'App Router') return routePath;
  return (
    routePath.replace(/\/(?:\([^/]*\)|@[^/]*)(?=\/|$)/g, '').replace(/\/(?:page|route)$/, '') || '/'
  );
}

/**
 * Reports the error of Next.js's `onRequestError(error, request, context)` as `captureError` does, in
 * the trace of the request that failed. `context.routePath` is the route template on the error line
 * and on the request's span. Returns at once, never throws and opens no connection.
 *
 * `request` is taken so the hook's arguments can be passed through; nothing of it is read. Call it in
 * the Node.js runtime only, next to `pharn-node-diagnostics/agent` loaded in `register()`:
 *
 * ```ts
 * export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
 *   if (process.env.NEXT_RUNTIME === 'nodejs') {
 *     const { reportNextError } = await import('pharn-node-diagnostics/nextjs');
 *     reportNextError(error, request, context);
 *   }
 * };
 * ```
 */
export function reportNextError(error: unknown, _request?: unknown, context?: unknown): void {
  let route: string | undefined;
  try {
    route = routeTemplateOf(context);
  } catch {
    // A context that cannot be read names no route.
  }
  // Read now, so the agent keeps the template and nothing else of `context`. Without one, a route
  // another integration recorded for the request (Express under a custom server) stays.
  if (route !== undefined) {
    const template = route;
    recordRoute(undefined, () => template);
  }
  captureError(error);
}
