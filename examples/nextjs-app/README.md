# nextjs-app example

The error recipe for a Next.js app (15 and later) run as a long-lived server:
[`instrumentation.js`](./instrumentation.js) is the file you put at the root of a Next.js app, or in `src/`
for a `src/app` or `src/pages` layout (as `instrumentation.ts` or `.js`). `register()` starts the agent in the
Node.js runtime. `onRequestError` hands every error Next caught while serving a request to `reportNextError`
from `pharn-node-diagnostics/nextjs`, which records it as an `error` line with origin `handled`, the trace id
of the request and its route template (`/blog/[slug]`), taken from `context.routePath`. The request's span
gets the template too. Nothing is sent anywhere.

The example does not install Next: [`server.mjs`](./server.mjs) stands in for the Next.js server. It sets
`NEXT_RUNTIME=nodejs`, calls `register()` before serving, and when its route handler (`GET /api/boom/[id]`)
throws it awaits `onRequestError(error, request, context)` with arguments shaped like Next's, then answers 500.

## Run it

From the repo root, after `npm run build`:

```bash
APP_PORT=3000 node examples/nextjs-app/server.mjs | node dist/esm/cli/bin.js serve
```

Then `curl http://127.0.0.1:3000/api/boom/42`: it answers 500, and the dashboard lists the error with
origin `handled`. The agent's `error` line has the template, `/api/boom/[id]`, as `route`.

In a real Next.js app, run it as a long-lived server (`next start`, or `output: 'standalone'`) and
pipe its stdout into `pharn-node-diagnostics serve` the same way. On a serverless function nothing reads the
agent's output (see `docs/LIMITS.md`). Next's documentation warns that the error a Server Component
render passes may not be the original instance; in the CORE-525 spike
(`docs/reviews/SPIKE-SERVERLESS-NEXTJS-2026-11-29.md`) it was the original object, with a `digest`
added.

Observed on Next.js 16.4.6 (Turbopack build, `next start`), Node 24, macOS (2026-12-24): the error line and the
request's span share the trace id and carry the same `route`: `/blog/[slug]` for `/blog/hello`,
`/api/items/[id]` for the route handler at `/api/items/42`, `/legacy/[id]` for the Pages Router page at
`/legacy/12`. An error thrown in `proxy.ts` did not reach the hook. What was not run is in `docs/LIMITS.md`
section 3.

`src/agent/example-error-recipes.integration.test.ts` runs this example and checks that the error
line and the request span share a trace id and the route template.
