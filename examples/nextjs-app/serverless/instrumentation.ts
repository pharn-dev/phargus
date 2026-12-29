import type { Instrumentation } from 'next';

// Report a server error to pharn.dev from a Next.js app on a serverless function (Vercel and the
// like). Errors only: nothing here imports `pharn-node-diagnostics/agent`, so no sampler and no request
// tracing start. reportNextError returns at once and is never awaited: it hands its request to
// the platform's `waitUntil` when there is one, so a route handler's 500 is not delayed. The
// reporter needs Node core, so it never loads in the Edge runtime.
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { reportNextError } = await import('pharn-node-diagnostics/pharn');
    reportNextError(error, request, context);
  }
};
