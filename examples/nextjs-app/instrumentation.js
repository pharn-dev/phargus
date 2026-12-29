// The error recipe for Next.js (15 and later) run as a server: this file is `instrumentation.ts` (or
// `.js`) at the root of a Next.js app, or in `src/` when the app uses a `src/app` or `src/pages`
// layout. It is plain JavaScript here only so the repository's type check does not need the package
// build; the TypeScript version in docs/API.md differs only in its type import.
//
// The agent needs Node core, so both functions do nothing in the Edge runtime.

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('pharn-node-diagnostics/agent');
  }
}

// Next calls this with the error it caught while serving a request (a Server Component render, a
// route handler, a Server Action), then the request and where it happened. reportNextError writes the
// error to the agent's queue, with `context.routePath` as the route template, and returns at once:
// nothing here waits on I/O, so the error response is not slowed. It sends the error to pharn.dev too
// when PHARN_NODE_DIAGNOSTICS_PHARN_KEY is set in this process.
export async function onRequestError(error, request, context) {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { reportNextError } = await import('pharn-node-diagnostics/pharn');
    reportNextError(error, request, context);
  }
}
