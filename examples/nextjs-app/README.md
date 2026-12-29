# nextjs-app example

Two recipes that call `reportNextError` in `onRequestError`: one for a Next.js app run as a long-lived
server, with the agent (below), and one for a serverless function, without it
([On a serverless function](#on-a-serverless-function)).

The server recipe for Next.js 15 and later: [`instrumentation.js`](./instrumentation.js) is
the file you put at the root of a Next.js app, or in `src/` for a `src/app` or `src/pages` layout
(as `instrumentation.ts` or `.js`). `register()` starts
the agent in the Node.js runtime, and `onRequestError` hands every error Next caught while serving a
request to `reportNextError`, which records it as an `error` line with origin `handled`, the trace id
of the request and its route template (`/blog/[slug]`), taken from `context.routePath`. The request's span
gets the template too.

The example for this recipe does not install Next:
[`server.mjs`](./server.mjs) stands in for the Next.js server. It sets `NEXT_RUNTIME=nodejs`, calls
`register()` before serving, and when its route handler (`GET /api/boom/[id]`) throws it awaits
`onRequestError(error, request, context)` with arguments shaped like Next's, then answers 500.

## Run it

From the repo root, after `npm run build`:

```bash
APP_PORT=3000 node examples/nextjs-app/server.mjs | node dist/esm/cli/bin.js serve
```

Then `curl http://127.0.0.1:3000/api/boom/42`: it answers 500, and the dashboard lists the error with
origin `handled`. The agent's `error` line has the template, `/api/boom/[id]`, as `route`.

`reportNextError` also sends the error to pharn.dev when `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` is set for the app. Set the key
for the app or for `pharn-node-diagnostics serve`, not for both: each would send the error.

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

## On a serverless function

A serverless function (Vercel and the like) has no pipe into `pharn-node-diagnostics serve`, and no timer is
guaranteed to run after the response, so the agent's output reaches nothing. Leave out `register()` and
call only `reportNextError` from `pharn-node-diagnostics/pharn` in `onRequestError`: it sends the error from
inside the function. These are the lines of
[`serverless/instrumentation.ts`](./serverless/instrumentation.ts):

```ts
import type { Instrumentation } from 'next';

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { reportNextError } = await import('pharn-node-diagnostics/pharn');
    reportNextError(error, request, context);
  }
};
```

For an error rate, also count the requests: call `countRequest()` first thing in each route handler,
Server Action or page rendered per request, as
[`serverless/app/api/boom/route.ts`](./serverless/app/api/boom/route.ts) does. It makes no network
request per call: the count goes with the next error, or on its own at most once a minute. Two calls
in one request count it twice: a Server Action that calls `revalidatePath` or sets a cookie renders
its page again in the same request, so leave the call out of that action when the page has it.

```ts
import { countRequest } from 'pharn-node-diagnostics/pharn';

export async function GET(): Promise<Response> {
  countRequest();
  // ...
}
```

- Set `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` in the project's environment variables. Without it nothing is sent.
- On Vercel, a deployment whose `VERCEL_ENV` is not `production` (a preview) sends nothing unless
  `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY` is set, a separate key for the preview environment on pharn.dev.
- The commit is `VERCEL_GIT_COMMIT_SHA` ("Automatically expose System Environment Variables" on).
- In a monorepo, set `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` to the app's folder in the repository, the project's Root
  Directory on Vercel (`apps/web`), so frame paths start at the root of the repository. Leave it unset
  when the app is at that root.
- `reportNextError` returns at once and is never awaited: its request goes to the platform's
  `waitUntil`, so a route handler's 500 is not held back by the send, and a Server Component
  error's send is not frozen half-way after the response. Repeats of an error within a second go in one
  more request, with their count.
- Nothing here imports `pharn-node-diagnostics/agent`: no sampler, no request tracing. Keep the `NEXT_RUNTIME` check: the reporter needs Node core and must not load in
  the Edge runtime.
- Frames are sent with their source path and line (`lib/thrower.ts:3`) when the server chunk maps
  ship with the function. Next.js writes them but leaves them out of the function, so add this
  build step to `next.config.ts` (as [`serverless/next.config.ts`](./serverless/next.config.ts)
  does); it also strips the maps' `sourcesContent`. Without it, frames are sent at their position in
  the built chunk, flagged `unmapped`.

```ts
import { addNextServerSourceMapsToTraces } from 'pharn-node-diagnostics/analyzer';

const nextConfig = {
  compiler: {
    runAfterProductionCompile: async ({ distDir }) => {
      await addNextServerSourceMapsToTraces(distDir);
    },
  },
};
```

Options and what is sent: `docs/API.md`, section `pharn-node-diagnostics/pharn`. Limits:
`docs/LIMITS.md` section 7.

### Run the example app

[`serverless/`](./serverless/) is a real Next.js 16 app: a Server Component (`app/boom/page.tsx`)
and a route handler (`app/api/boom/route.ts`) that both throw from `lib/thrower.ts`, the
instrumentation file above, and [`receiver.mjs`](./serverless/receiver.mjs), a local stand-in for
pharn.dev's intake that prints one line per error it receives. It has its own `package.json`: it is
not part of the repository's install, and CI does not run it. Its `package.json` lists Next and
React only; this package is linked from the repository root with `npm install --no-save ../../..`
(a released version would be a normal dependency), so build it first:

```bash
npm run build                                  # at the repository root
cd examples/nextjs-app/serverless
npm install
npm install --no-save ../../..                 # links pharn-node-diagnostics from the repository
npx next build
RECEIVER_DELAY_MS=2000 node receiver.mjs &     # answers each report after 2 s
PHARN_NODE_DIAGNOSTICS_PHARN_KEY=test-key-local \
PHARN_NODE_DIAGNOSTICS_PHARN_URL=http://127.0.0.1:3199/api/v1/errors \
VERCEL_ENV=production \
VERCEL_GIT_COMMIT_SHA=0123456789abcdef0123456789abcdef01234567 \
  npx next start -p 3200 &
curl -s -o /dev/null -w '%{http_code} in %{time_total}s\n' http://127.0.0.1:3200/boom
curl -s -o /dev/null -w '%{http_code} in %{time_total}s\n' http://127.0.0.1:3200/api/boom
```

Observed on Next.js 16.4.6, Node 24.13.1, macOS (2026-11-29): both answer 500 at once although the
receiver holds each report for 2 s, and the receiver gets one request for each of the two errors,
each with the commit and the frame mapped to the line that threw:

```
500 in 0.075369s
500 in 0.015500s
receiver on http://127.0.0.1:3199/api/v1/errors
request 1 auth=yes class=Error origin=handled commit=0123456789abcdef0123456789abcdef01234567 count=1 frame=lib/thrower.ts:3:9
request 2 auth=yes class=Error origin=handled commit=0123456789abcdef0123456789abcdef01234567 count=1 frame=lib/thrower.ts:3:9
```

Built with `PHARN_NODE_DIAGNOSTICS_NO_SOURCE_MAPS=1 npx next build` (the step skipped), the frames are sent at
their built position instead:

```
request 1 auth=yes class=Error origin=handled commit=0123456789abcdef0123456789abcdef01234567 count=1 frame=.next/server/chunks/ssr/[root-of-the-server]__1xjunwln82_lg._.js:1:1578 unmapped
request 2 auth=yes class=Error origin=handled commit=0123456789abcdef0123456789abcdef01234567 count=1 frame=.next/server/chunks/[root-of-the-server]__1-7dio1f3_-2l._.js:1:245 unmapped
```

The same two results came from the app built with `output: 'standalone'` and run with
`node .next/standalone/examples/nextjs-app/serverless/server.js`.

That output predates `countRequest()`: each error now also prints a `traffic` line. Observed with it
on the same Next.js version (2026-12-23), with an extra route that calls `countRequest()` and answers
200: 20 requests to it, one to `/boom`, 3 more, one to `/api/boom`, then 3 more, the last one a
minute after the others. The page, the routes and `instrumentation.ts` share one count, and the 28
requests arrive in three sends:

```
request 1 traffic commit=0123456789abcdef0123456789abcdef01234567 requests=21
request 2 traffic commit=0123456789abcdef0123456789abcdef01234567 requests=4
request 3 traffic commit=0123456789abcdef0123456789abcdef01234567 requests=3
```

With `VERCEL_ENV=preview` and no `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY`, the receiver gets nothing.

`next start` has no `waitUntil`, so here each report runs on its own. The `waitUntil` hand-off, the
2 s receiver against the route handler's 500, one request for each of two errors and the no-key
case are also checked on every CI run by `src/pharn/next-reporter.integration.test.ts`, which calls
`reportNextError` with the arguments Next passes.
