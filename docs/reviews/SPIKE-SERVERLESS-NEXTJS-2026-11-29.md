# Spike: Pharn Node Diagnostics on serverless and in a Next.js application on Vercel (2026-11-29)

Linear: CORE-525 (LP2.7), epic CORE-488. Time-boxed spike: it produces this result, no feature.

**Decision: supported for errors only.** The error path (Next.js `onRequestError`, map the frames,
send before the instance is frozen) can run on a serverless function, shown locally, on two
conditions: the send is handed to the platform's `waitUntil` instead of being awaited, and frames are
mapped where the build's source maps are, which a deployed function probably lacks (Q3). Both are
now built: `reportNextError` sends inside `waitUntil` (CORE-548), and it maps the frames in-process
through the chunk maps that a `next.config` build step ships with the function, confirmed on a
Vercel preview (CORE-550, at the end of this document).
The sampler and the request traces are **not supported** on a serverless function: nothing reads
their output, and a frozen instance makes the sampler report a false stall. A Next.js app that runs
as a long-lived server (`next start`, or `output: 'standalone'` on a host you run) is a normal Node
process and is fully supported.

**Where the exporter (CORE-524) must live on serverless: in-process.** There is no pipe and no
`pharn-node-diagnostics serve` next to a function, and no timer is guaranteed to run again after the response. The
payload builder decided in CORE-519 must be callable from `onRequestError`, send one request for
that error, and hand the promise to the platform's `waitUntil`. The collector listener stays the
path for `pharn-node-diagnostics serve`.

## What was run

Everything ran locally. Nothing was deployed to Vercel or any hosted service. Answers about the
platform itself are marked **from docs, not run on platform**. (The CORE-550 follow-up at the end
of this document was deployed to a Vercel preview, and answers Q3's open platform question.)

| Item                   | Version                                                                 |
| ---------------------- | ----------------------------------------------------------------------- |
| OS                     | macOS 27.0.1, arm64, 8 cores                                            |
| Node.js                | 24.13.1                                                                 |
| Next.js                | 16.4.6 (`latest` on 2026-11-29), Turbopack build, App Router            |
| React                  | 19.3.1                                                                  |
| Pharn Node Diagnostics | 0.3.0 at `08070b2`, `npm run build` then `npm pack`, tarball installed  |
| Load tools             | autocannon 8, `node --cpu-prof`; `@vercel/functions` 3.12.0 (read only) |

The throwaway app lived in the session scratch directory, outside the repository. It had:

- `app/rsc-ok/page.tsx`: a dynamic Server Component; `app/api/ok/route.ts`: a route handler
  returning JSON.
- `app/boom/page.tsx` (Server Component) and `app/api/boom/route.ts` (route handler), both calling
  `explode()` in `lib/thrower.ts`, which creates `new Error(...)` on line 10, stores the object in a
  global map keyed by path, and throws it.
- `instrumentation.ts`: `register()` does `await import('pharn-node-diagnostics/agent')` when
  `NEXT_RUNTIME === 'nodejs'`. `onRequestError` compares the error it gets with the stored object,
  parses `error.stack`, maps the first frame twice (Node's `findSourceMap`, and the `.map` file next
  to the chunk read with `new SourceMap()` from `node:module`), then `await fetch()`es a JSON report
  to a local receiver on `127.0.0.1:3199` that answers after a set delay.

Reproduce: create a Next 16 app as above, `npm i <pharn-node-diagnostics tarball>`, `next build`, then
`SPIKE_AGENT=1 PHARN_NODE_DIAGNOSTICS_OUTPUT=samples.ndjson next start` (or `node .next/standalone/server.js` for
the standalone build), and stop and resume the server process with `kill -STOP` / `kill -CONT`.

**The machine was heavily loaded by other jobs during the run** (load average 33 to 147 on 8 cores).
Functional results are unaffected; the cost numbers in Q5 are noisy and are reported as such.

## Q1. Does the agent load under a Next.js server, and what does the sampler report?

**Yes, under `next start` and under the standalone `server.js`.** `register()` imported the agent in
8.5 to 17.4 ms. Sample lines arrived every second (`PHARN_NODE_DIAGNOSTICS_INTERVAL_MS` default) and every request
produced a span (`GET /api/ok`, `GET /boom` with `statusCode: 500`), because the agent patches
`http.Server.prototype.emit` and Next's server is a `node:http` server. `next start` runs the server
in a child process (`next-server`); the agent starts there, where `register()` runs.

Turbopack **bundles** the agent into a server chunk (`.next/server/chunks/[root-of-the-server]__….js`)
instead of loading it from `node_modules`; the standalone trace still copies `dist/esm/agent/*` but
nothing loads it. The once-per-process `Symbol.for` guard still holds. Keep the `NEXT_RUNTIME` check:
the agent needs Node core and must never load in the Edge runtime.

**Frozen instance (SIGSTOP 10 s, SIGCONT), same result under both servers:**

```
sample 1795944552844 gap 1003 ms   el max     4.0 p99     4.0 mean    1.1 ms
sample 1795944562863 gap 10019 ms  el max  9997.6 p99  9997.6 mean 9993.4 ms   <- first tick after thaw
sample 1795944563862 gap 999 ms    el max    30.7 p99    14.0 mean    3.0 ms
```

- No sample is written while frozen. The `setInterval` fires **once** on thaw (no catch-up burst),
  then runs on schedule.
- The first sample after the thaw reports the whole freeze as **event-loop delay**: max and p99 equal
  the freeze (10 s), because `monitorEventLoopDelay`'s own timer was late by that much. On a
  serverless function, where an instance sleeps between requests, every first sample after an idle
  period would show a stall that never happened.
- The first request after thaw was served normally (14 to 107 ms).

On Vercel (**from docs, not run on platform**): Fluid compute reuses an instance for several
invocations and suspends it when idle ("idle pool clients are properly released before functions
suspend", `@vercel/functions` docs). Output goes to stdout, which is the function's runtime log, not
a pipe into `pharn-node-diagnostics serve`: one JSON line per second per instance becomes log volume, and what is
still queued when an instance is stopped is lost.

## Q2. Can the error path alone run there?

**The error object is the original one, and its frames are usable once mapped.** For both the
Server Component render error and the route handler error, `onRequestError` received the very object
`explode()` threw (`sameObject: true`), with the same message; the Server Component error carried a
`digest` added by Next. The Next.js docs warn the object "might not be the original error instance"
during Server Components rendering; in this case (an async Server Component that throws) it was. Not
covered: errors raised during client-component SSR (`renderSource: 'server-rendering'`) and Server
Actions.

`context` was `{ routerKind: 'App Router', routePath: '/boom', routeType: 'render',
renderSource: 'react-server-components' }` and `{ routePath: '/api/boom', routeType: 'route' }`.

The stack is short and points into minified chunks:

```
Error: spike boom from /boom
    at b (/…/.next/server/chunks/ssr/[root-of-the-server]__00dwdzktw1can._.js:1:1598)
    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)
```

The page component's frame is gone (the minifier inlined `explode` into it), so the one in-app frame
is the throw site. Mapped, it is `lib/thrower.ts` line 10, column 19: right (see Q3).

**Is the hook awaited? It depends on where the error came from.** The receiver answered after 2 s:

| Route                       | Response time | Send time inside the hook | Hook awaited before the response? |
| --------------------------- | ------------- | ------------------------- | --------------------------------- |
| `/api/boom` (route handler) | 2.01 s        | 2.01 s                    | yes: the response waits           |
| `/boom` (Server Component)  | 0.067 s       | 2.04 s                    | **no**: the 500 is sent first     |

Next's source agrees: `route-module.js` `await`s `instrumentationOnRequestError`, while the React
Server Components error handler (`create-error-handler.js:125`) calls `onReactServerRenderError(err)`
and drops the returned promise; it is not passed to any `waitUntil` either. So:

- Awaiting a network send in the hook **slows the error response** of a route handler by the send's
  duration.
- For a Server Component error, an awaited send **outlives the response**; on a platform that
  freezes the instance after the response, it can be frozen half-way. Simulated with a receiver
  that answers after 1 s and `SIGSTOP` as soon as the 500 arrived (479 ms), `SIGCONT` 5 s later: the
  report's body had reached the local receiver 161 ms before the freeze, but the hook's `fetch`
  finished only after the resume (5330 ms). Over a real network, or with more work before the send,
  the body itself would be cut off.

Both are solved the same way: start the send without awaiting it and give the promise to `waitUntil`.

`waitUntil` (**from docs, not run on platform**): "Extends the lifetime of the request handler for
the lifetime of the given Promise"; such promises "have the same timeout as the function itself"
and are cancelled if it times out. For Next.js 15.1 and later Vercel recommends Next's `after()`.
The `@vercel/functions` 3.12.0 implementation is three lines:
`globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(promise)`, a no-op off
Vercel. Pharn Node Diagnostics can call that global itself and keep zero dependencies; off Vercel it falls back to
a bounded fire-and-forget send.

Measured cost of the hook's own work: parsing the stack and mapping one frame took 0 to 3 ms; the
first `.map` read per chunk is the expensive part.

## Q3. Are the server source maps available at run time, and does a frame map back?

| Build                                    | `.map` files in `.next/server`   | Chunk maps next to the running code |
| ---------------------------------------- | -------------------------------- | ----------------------------------- |
| `next build` (default config, Turbopack) | 49 of 60 `.js` (3.6 MB in total) | yes                                 |
| `output: 'standalone'`                   | 7 (one per route entry)          | **no**: chunk maps are not traced   |

- Next 16 with Turbopack emits server maps **by default**; `experimental.serverSourceMaps: false`
  turns them off (`docs/01-app/02-guides/memory-usage.md` in the `next` package).
  `productionBrowserSourceMaps` is for client bundles only. The chunk ends with
  `//# sourceMappingURL=…`, and the map embeds `sourcesContent` (the full source).
- Mapping the frame through the `.map` file with `new SourceMap(payload).findEntry()` gave
  `../../../../lib/thrower.ts`, line 10 (1-based), relative to the map, i.e. `lib/thrower.ts` in the
  repository. Correct.
- `findSourceMap(chunk)` returns `undefined` unless source-map support was on before the chunk
  loaded. With `NODE_OPTIONS=--enable-source-maps` it returned the map and the same entry, as a
  `file://` URL. Even then `error.stack` inside the hook still named the chunk; only Next's own log
  line was rewritten (`at b (lib/thrower.ts:10:15)`). Do not rely on a rewritten stack: map frames
  explicitly.
- Standalone: the throw-site chunk had no `.map`, so the frame could not be mapped. Two
  `outputFileTracingIncludes` attempts (`'/*'` and `'/**'` with `.next/server/**/*.map`) did not add
  them in a Turbopack build. Copying `.next/server/**/*.js.map` into the standalone folder after the
  build made the mapping work again.
- On Vercel (**from docs, not run on platform**): functions are packaged from Next's file traces,
  like `standalone`, so the chunk maps are probably not in the function bundle; this was not
  confirmed on the platform. Vercel's own conformance rule recommends uploading maps to the error
  service and emptying them before deploy.

So in-process symbolization on serverless cannot be assumed. The robust path is to send the built
position with the commit and the deployment id, mark it `unmapped`, and map it where the build's
maps are (a follow-up).

**Resolved in CORE-550 (end of this document):** confirmed on a Vercel preview, the function has no
`.map` at all; a build step that adds the chunk maps to Next's file traces ships them, and the frame
then maps in-process to `lib/thrower.ts` line 10. That is the supported path.

## Q4. Which commit variable, and is it the commit pharn-ci saw?

**From docs, not run on platform** (Vercel "System environment variables", updated 2026-07-15):

- `VERCEL_GIT_COMMIT_SHA`, "The git SHA of the commit the deployment was triggered by", available at
  **both build and runtime**, when "Automatically expose System Environment Variables" is on (the
  project setting; it also gates the deployment id used by Skew Protection).
- Also at runtime: `VERCEL_GIT_COMMIT_REF` (branch), `VERCEL_GIT_PULL_REQUEST_ID`, `VERCEL_ENV`
  (`production`, `preview`, `development`), `VERCEL_DEPLOYMENT_ID`. `VERCEL_GIT_PREVIOUS_SHA` is
  build time only.
- A deployment made without Git (CLI upload) may have no `VERCEL_GIT_*` values; then the commit is
  unknown, as CORE-522 specifies.

Whether it equals what pharn-ci saw (reasoning from GitHub and Vercel docs):

- **Production deploy of the default branch:** Vercel builds the pushed head of `main`. After a squash
  or merge commit lands, that is the commit of the push to `main`, the same `GITHUB_SHA` that
  pharn-ci's run on the default branch sees. They match.
- **Preview deploy of a pull request:** Vercel builds the branch head (the PR's
  `head.sha`). pharn-ci on a `pull_request` event runs on GitHub's test merge commit
  (`refs/pull/N/merge`, which is `GITHUB_SHA` there), not the head. They do **not** match, and after a
  squash merge the head commit is not on `main` at all. CORE-519 sends no environment name (the
  environment comes from the key), so previews need their own key, or the in-process reporter skips
  sending when `VERCEL_ENV` is not `production`.

## Q5. Cost per request under `next start`

The machine's load average was 40 to 147 during these runs, so absolute numbers are inflated and
noisy. Two methods:

**A. Fixed request count, server CPU time (`ps cputime`), standalone `server.js`, 10 connections:**

| Route                        | Requests | Without agent | With agent  | Difference      |
| ---------------------------- | -------- | ------------- | ----------- | --------------- |
| `/api/ok` (route handler)    | 4000     | 1200 µs/req   | 1198 µs/req | none measurable |
| `/rsc-ok` (Server Component) | 2000     | 3550 µs/req   | 3720 µs/req | +4.8%           |

A CPU profile of the `/rsc-ok` run with the agent, mapped through the chunk's source map: functions
from the agent's own files hold **0.74%** of busy CPU samples (self time). This leaves out the Node
internals the agent calls (`AsyncLocalStorage`, `diagnostics_channel`), so it is a lower bound.

**B. `next start`, autocannon at a fixed 100 req/s, 3 alternating rounds of 20 s:** CPU per request
ranged 985 to 2022 µs without the agent (median 1618) and 1638 to 2362 µs with it (median 2080) on
`/api/ok`; the rounds of the two modes overlap. Inconclusive on this machine.

Agent import in `register()`: 8.5 to 17.4 ms once per instance, which on serverless is added to
every cold start. RSS at start was 62 to 94 MB in both modes.

These are consistent with `docs/LIMITS.md` §1 (a few µs per traced request), which a request costing
1 to 4 ms in Next.js cannot resolve. For the errors-only use on serverless the cost per request can
be nothing, provided the error reporter does not start the sampler and tracing (importing
`pharn-node-diagnostics/agent` starts both): the hook's work then happens only when a request fails.

## What this means for the open tickets

- **CORE-522 (commit, merged in #204):** `VERCEL_GIT_COMMIT_SHA` is on its list, and it is set at
  runtime. Preview deployments carry the PR head, which pharn-ci never ran on (Q4).
- **CORE-521 (`captureError` and recipes):** the Next.js recipe is `onRequestError` in
  `instrumentation.ts`, guarded by `NEXT_RUNTIME === 'nodejs'`, never awaiting the network.
- **CORE-523 (symbolization):** in-process mapping works when the `.map` files are next to the code,
  but the traced output (standalone, and likely Vercel) leaves the chunk maps out.
- **CORE-524 (exporter):** see the decision at the top.

## Follow-ups filed

Team Core, project pharn-node-diagnostics, parent CORE-488, label Feature, state Backlog:

- CORE-548: Report a Next.js error from `onRequestError` on serverless, sent inside `waitUntil`
- CORE-549: A frozen and resumed process must not report the freeze as event-loop delay
- CORE-550: Map the frames of a Next.js server error when the chunk maps are not deployed

## CORE-550: the chunk maps on a Vercel preview (2026-11-29)

Question: can the chunk maps reach a deployed function, so a frame is mapped where it was thrown
(in-process, as CORE-523 does), or must frames be sent unmapped and mapped by the receiver from
uploaded maps? **Answer: they can. Supported path: ship the maps with the function (option a).**

**Setup.** A throwaway Next.js 16.4.6 app (Turbopack, App Router, React 19.3.1) in the session
scratch directory: `lib/thrower.ts` creates the `Error` on line 10 and throws it; `app/boom/page.tsx`
is a dynamic Server Component and `app/api/probe/route.ts` a route handler, both calling it (the
route catches the error and answers with the mapped frames). `instrumentation.ts`'s `onRequestError`
logs the mapped frames of the error it gets. Pharn Node Diagnostics was this branch, `npm pack`ed and installed from
the tarball; the frames were parsed from `error.stack` and passed to `mapErrorFramesInProcess`.
Vercel project `phargus-core-550-maps` (team pharn), created for this and left in place; preview
deployments only, made with `vercel deploy` from the scratch directory, no Git, no environment
variables set. The function ran with `cwd` `/var/task` and Node.js v26.13.1, region `iad1`. Vercel
built it with Next's adapter (`Applying modifyConfig from Vercel`, `Running onBuildComplete from
Vercel` in the build log), which packages each function from the `.nft.json` trace files.

**Tracing settings tried first (local, Turbopack, `output: 'standalone'`).** `outputFileTracingIncludes`
with key `'/*'` and the globs `./.next/server/**/*.js.map`, `.next/server/**/*.js.map`,
`.next/**/*.map`, `./.next/server/chunks/**/*` and `./.next/BUILD_ID`: none was added to any trace.
In the same config `./extra/**/*` (a directory outside `.next`, holding a `fake.js.map`) was added,
so the key and the glob form work, but a Turbopack build does not see `.next`. The chunk maps did
not reach the standalone folder (5 maps, the route entries', of 39 in `.next/server`).

**The build step that works.** In `next.config`, `compiler.runAfterProductionCompile` (run after
compilation, before the standalone copy and before Vercel's adapter reads the traces):

```js
import { addNextServerSourceMapsToTraces } from 'pharn-node-diagnostics/analyzer';

const nextConfig = {
  compiler: {
    runAfterProductionCompile: async ({ distDir }) => {
      const { traces, maps } = await addNextServerSourceMapsToTraces(distDir);
      console.log(`pharn-node-diagnostics: added ${maps} server source maps to ${traces} traces`);
    },
  },
};
export default nextConfig;
```

It logged `pharn-node-diagnostics: added 66 server source maps to 6 traces` in the Vercel build. It strips
`sourcesContent` from each map it adds; the deployed map read back had none.

**Observed output.**

- **Default config, no step:** `https://phargus-core-550-maps-q1atyo0z2-pharn.vercel.app`
  (`dpl_AfQ9aDQeJMG6zM25t4NNiyQzyWLZ`, probed with a hand-written mapper before Pharn Node Diagnostics was
  installed). The route handler's function held 12 `.js` files under `.next/server` and **no
  `.map`**, not even the route entry's. Frame `/var/task/.next/server/chunks/[root-of-the-server]__1hzi2uml0ozlk._.js:1:377`:
  map file missing.
- **With the step:** `https://phargus-core-550-maps-5vudkjzsw-pharn.vercel.app`
  (`dpl_Eu95nKhPJFnG9kuJPhXoiVmv5MaZ`). `/boom` (Server Component, through `onRequestError`):
  built `chunks/ssr/[root-of-the-server]__1dkl0niqlnl-8._.js:1:1647` mapped to
  `{ path: 'lib/thrower.ts', line: 10, column: 21, function: 'b', inApp: true }`. `/api/probe`
  (route handler): built `chunks/[root-of-the-server]__1hzi2uml0ozlk._.js:1:6152` mapped to
  `lib/thrower.ts` line 10, column 17. An earlier deployment of the same step written inline in
  `next.config` (`https://phargus-core-550-maps-47c7gi8qq-pharn.vercel.app`,
  `dpl_6mLbb2LJskwuvzDgdQk7youbEVNz`) counted the maps in the functions: 8 `.map` for 12 `.js` in
  the route handler's, 33 for 40 in the page's, and gave the same lines.
- **The step skipped** (`vercel deploy --build-env CORE550_NO_MAPS=1`, which the test config reads
  to return early): `https://phargus-core-550-maps-fulrlw3sg-pharn.vercel.app`
  (`dpl_68aULCrCkjNCKtDj35yVVBKjvxxu`). Both frames kept their built position with
  `unmapped: true`, for example `{ path: '.next/server/chunks/ssr/[root-of-the-server]__1dkl0niqlnl-8._.js', line: 1, column: 1647, inApp: true, unmapped: true }`.

The same app under `output: 'standalone'` locally (`node .next/standalone/server.js`, Node 24.13.1)
gave the same results: `lib/thrower.ts` line 10 with the step (38 maps in the standalone
`.next/server`), the built position and `unmapped: true` without it (5 maps, none for a chunk).
Mapping the first error took 12 to 22 ms locally and about 55 ms on a cold Vercel instance (the
dynamic import of the probe included).

**The reporter end to end (after CORE-548 merged).** `examples/nextjs-app/serverless` (its
`lib/thrower.ts` throws on line 3, column 9), copied to the scratch directory with the package
installed from this branch's tarball instead of linked, and one change to `instrumentation.ts` for
the check: `reportNextError` got `previewKey` and an intake address on a made-up `.invalid` host,
and a `fetch` stand-in logged the body sent there and answered 202, so the real reporter ran
(payload, `waitUntil`, send) with no receiver reachable from Vercel. No commit is in the payloads:
a CLI deployment without Git has no `VERCEL_GIT_COMMIT_SHA`.

- With the step (`pharn-node-diagnostics: added 50 server source maps to 5 traces`):
  `https://phargus-core-550-maps-8wbdckajr-pharn.vercel.app`
  (`dpl_498YMbUuQxbmTkidm2dE62hYG6UR`). `/boom` sent
  `{ inApp: true, path: 'lib/thrower.ts', line: 3, column: 9, function: 'b' }`, `/api/boom`
  `{ inApp: true, path: 'lib/thrower.ts', line: 3, column: 9 }` then
  `{ inApp: false, function: 'AsyncLocalStorage.run' }`.
- The step skipped: `https://phargus-core-550-maps-mrjl2khv5-pharn.vercel.app`
  (`dpl_GyUY7W4xqnWaz2bcJ4wvJHBkWwBe`). `/boom` sent
  `{ inApp: true, path: '.next/server/chunks/ssr/[root-of-the-server]__1dkl0niqlnl-8._.js', line: 1, column: 1578, function: 'b', unmapped: true }`,
  `/api/boom` the chunk `[root-of-the-server]__0uc8_0l0xgs3p._.js` line 1, column 245, `unmapped`.

The decision, its conditions and its limits are in `docs/LIMITS.md` section 8.
