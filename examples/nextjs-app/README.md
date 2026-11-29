# nextjs-app example

The `captureError` recipe for Next.js 15 and later: [`instrumentation.js`](./instrumentation.js) is
the file you put at the root of a Next.js app, or in `src/` for a `src/app` or `src/pages` layout
(as `instrumentation.ts` or `.js`). `register()` starts
the agent in the Node.js runtime, and `onRequestError` hands every error Next caught while serving a
request to `captureError`, which records it as an `error` line with origin `handled` and the trace id
of the request.

The example does not install Next: the repository adds no dependency for examples.
[`server.mjs`](./server.mjs) stands in for the Next.js server. It sets `NEXT_RUNTIME=nodejs`, calls
`register()` before serving, and when its route handler (`GET /api/boom`) throws it awaits
`onRequestError(error, request, context)` with the arguments Next passes, then answers 500.

## Run it

From the repo root, after `npm run build`:

```bash
APP_PORT=3000 node examples/nextjs-app/server.mjs | node dist/esm/cli/bin.js serve
```

Then `curl http://127.0.0.1:3000/api/boom`: it answers 500, and the dashboard lists the error with
origin `handled`.

In a real Next.js app, run it as a long-lived server (`next start`, or `output: 'standalone'`) and
pipe its stdout into `phargus serve` the same way. On a serverless function nothing reads the
agent's output (see `docs/LIMITS.md`). Next's documentation warns that the error a Server Component
render passes may not be the original instance; in the CORE-525 spike
(`docs/reviews/SPIKE-SERVERLESS-NEXTJS-2026-11-29.md`) it was the original object, with a `digest`
added.

`src/agent/example-error-recipes.integration.test.ts` runs this example and checks that the error
line and the request span share a trace id.
