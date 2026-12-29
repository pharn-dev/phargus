# Pharn Node Diagnostics — Feature List

**Everything in this document is in scope.** We build the full version; nothing is deferred to
"later". The markers record what the code on `main` does today, so a reader can tell a built
feature from a planned one.

Status legend:

- ✅ **Implemented** — in the code, with tests.
- 🟡 **Partly implemented** — the note says what is missing.
- ⬜ **Not built yet** — in scope, no code yet.

---

## 1. Installation & integration

- ✅ One-line injection: `require('pharn-node-diagnostics/agent')` / `import 'pharn-node-diagnostics/agent'`.
- ✅ Preload via `node --require pharn-node-diagnostics/agent app.js` or `node --import pharn-node-diagnostics/agent app.mjs` (no
  source edit needed).
- ✅ Zero external dependencies in the agent (Node core only; enforced by ESLint).
- ✅ Dual package: ESM + CJS, twelve subpath exports.
- ✅ Config via env vars (`PHARN_NODE_DIAGNOSTICS_OUTPUT`, `PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES`, `PHARN_NODE_DIAGNOSTICS_INTERVAL_MS`,
  `PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND`, `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER`, `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES`, `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL`, `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS`, `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS`, `PHARN_NODE_DIAGNOSTICS_ENABLED`) + `pharn-node-diagnostics.config.json`, or one explicit `.json` file pinned with `PHARN_NODE_DIAGNOSTICS_CONFIG`. A config file is parsed, never executed: a `pharn-node-diagnostics.config.js` is not read and gets one warning. Unknown `PHARN_NODE_DIAGNOSTICS_*` variables warn, listing the valid names, and are ignored (the CLI's `PHARN_NODE_DIAGNOSTICS_TOKEN`, `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`, `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR`, `PHARN_NODE_DIAGNOSTICS_OBSERVATORY`, `PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL`, `PHARN_NODE_DIAGNOSTICS_DEBUG`, `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`, `PHARN_NODE_DIAGNOSTICS_PHARN_URL`, `PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION`, `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` and `PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL` are ignored silently; `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY` is not).
- ✅ A file output has a size bound (`PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES`, default 64 MiB, `0` = none): at
  the bound it is renamed to `<file>.1` and a new `0600` file is started, so at most twice the
  bound is on disk.
- ✅ Tracing can be reduced or switched off without switching the samplers off:
  `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER` (config key `spanBuffer`, 0 to 65536, default 1024) is the number of spans
  kept per sampling interval, and `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0` turns HTTP tracing off (no `emit` wrap,
  no `AsyncLocalStorage`; `currentTraceId()` is `undefined` unless an OpenTelemetry span is active;
  only the request counter stays subscribed).
  The variable is read before anything is patched; `spanBuffer: 0` in a config file switches
  tracing off once the file is read. Measured costs: `docs/LIMITS.md` §1.
- ✅ Runs next to an OpenTelemetry SDK in the same process (CORE-1133), detected through the global of
  `@opentelemetry/api`, with no import: errors and `currentTraceId()` use the active OpenTelemetry
  span's trace id, and Pharn Node Diagnostics writes no request spans while a tracer provider is registered, which one
  warning on stderr says. `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1` (config key `spansWithOtel`) writes them anyway.
- ✅ Each process names the commit it runs: the agent reads `PHARN_NODE_DIAGNOSTICS_COMMIT` once at start, or
  else the revision in `OTEL_RESOURCE_ATTRIBUTES` (`vcs.ref.head.revision`) when it is a commit, or
  else the first of `VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`, `RAILWAY_GIT_COMMIT_SHA`,
  `HEROKU_BUILD_COMMIT` and `HEROKU_SLUG_COMMIT` that is set. A value must be 7 to 40 hexadecimal
  characters; anything else is ignored, counted in the header line's `commitIgnored` and warned
  about once on stderr, except a revision passed over for a platform variable. The agent never runs
  `git` and never reads `.git`. The commit goes into one
  header line, beside the Node.js version, before the process's first sample, span or handled error;
  with no commit set, a process that ends before any of them writes no header line.
  The collector attaches the commit to every window, span and error of that process, the dashboard header
  shows the short sha (or that the commit is unknown), and the OTLP resource carries it as
  `vcs.ref.head.revision`.
- ✅ CLI: `pharn-node-diagnostics serve` reads the agent's NDJSON from stdin or a file and serves the dashboard,
  so `node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve` is the whole setup.
  Loopback by default; a non-loopback `--host` requires a token. ESM-only, not an `exports` subpath.
- 🟡 Works the same locally and in production. The agent does; the dashboard needs a collector
  process (`pharn-node-diagnostics serve`, or one you wire yourself as in `examples/express-app`), and the
  default output is the app's stdout. Sending errors to pharn.dev needs neither: see
  `pharn-node-diagnostics/observatory` in §4.
- ✅ Published to npm: `pharn-node-diagnostics` (under this name from 0.9.0; the first release, 0.1.0 on 2026-10-12, had another name; `CHANGELOG.md` lists every version). Changes on `main` since the latest release are under `Unreleased` in `CHANGELOG.md`; build from source to get them before the next release.

## 2. Runtime metrics (the headline diagnostics)

- ✅ Event loop lag (min, max, mean, p50, p99 per interval; aggregated per window). Values are the
  delay beyond the timer interval the histogram samples at (10 ms), so an idle loop reads close to 0.
  The window's `max`, `p99`, `p50` and `min` are each the largest of the samples' values (so not
  percentiles over the window, nor its smallest delay), and its `mean` is the mean of the samples'
  means, rounded down (not weighted by histogram counts). Alerts and OTLP take all five; the
  dashboard's lag card shows only p99 and max, on purpose.
  A process that was stopped and resumed reports `suspendedMs` instead of the stop as delay; windows
  count those samples in `suspended` and leave them out of the event-loop figures (`docs/LIMITS.md`
  §9).
- ✅ Memory pressure (samples carry heap used/total, RSS, external and array buffers; windows keep
  the last and max heap used and RSS).
- ✅ GC events (count, total and max pause, by kind) from `PerformanceObserver` `gc` entries. There
  is no `--trace-gc` text hook; the observer gives the same counts without parsing. Collector windows
  add up the counts by kind (`kinds`: minor, major, incremental, weakcb) beside `count`,
  `totalPause` and `maxPause`, and the dashboard's GC card, alerts and OTLP use them.
- ✅ Stream backpressure hotspots (where writes stall, by call site) for `Writable` subclasses,
  `fs.WriteStream`, `Duplex`, `Transform`, `PassThrough`, `net.Socket`, `tls.TLSSocket`,
  `http.ServerResponse` and `http.ClientRequest`. Collector windows keep the top 5 call sites by
  total stall (merged by site across the window's samples, sites cut to 256 characters, at most 64
  distinct sites tracked per window), and the dashboard shows them; they are not an alert metric
  and not exported over OTLP.
- 🟡 Request tracing with an automatic `traceId` — **no user-code instrumentation**, powered by
  AsyncLocalStorage. Covers incoming requests to `node:http` and `node:https` servers, honouring
  an incoming W3C `traceparent`. A request aborted by the client or destroyed (a timeout) leaves a
  span marked `aborted: true`, shown as an error in the waterfall and in OTLP. Next to an
  OpenTelemetry SDK no request spans are written (§1). Missing: other entry points, such as an HTTP/2
  server or a queue consumer, get no span.
- ✅ Outgoing HTTP requests (CORE-1134): each one the app sends with `node:http`, `node:https`, `fetch` or
  `undici` while it serves a request gets a client span under that request's span, with method, status
  and the time to the response headers. The host and the path (no query) are recorded only with
  `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1`. `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS` names the hosts whose requests carry a W3C
  `traceparent`, so that one trace covers both services; by default none does. Not covered: HTTP/2,
  gRPC and upgrades (`docs/LIMITS.md` §3).
- 🟡 Route templates: with the middlewares of `pharn-node-diagnostics/express` or the plugin of
  `pharn-node-diagnostics/fastify`, a request's span and error lines carry `route` when a route had
  matched by the time the line is written: its pattern as the app declares it (`/users/:id`), not the
  path of the request. The commit comparison (§4), the dashboard and the OTLP `metadata` profile use
  it. With `pharn-node-diagnostics/hono` and `pharn-node-diagnostics/nestjs`, and on Next.js with `reportNextError` (`/blog/[slug]`,
  CORE-1151), only failed requests carry it. Missing: the mount path of a mounted Express router, the
  successful requests of Hono and Next.js, and other frameworks.
- ✅ Request counter: every sample line carries `requests`, the HTTP requests received since the
  agent started, counted with or without tracing (CORE-1147).
- ✅ Loss accounting: bounded output lanes with `dropped: { samples, spans }` on every sample line,
  plus `errors` (handled errors over `captureError`'s cap) once it is above 0.
- ✅ Uncaught errors: an uncaught exception or unhandled rejection is written as one `error` line
  (class, the class names of up to 3 causes, `code` when it is letters, digits and `_`, origin `uncaught` or `rejection`, up to 32
  frames parsed from the stack with file, line, column and function, the trace id of the request in
  progress, a timestamp), synchronously, before the process exits. The agent listens on
  `uncaughtExceptionMonitor` only, so whether the process dies, its exit code and its stderr are
  what they are without the agent. An error that ends a worker thread is written the same way, by the
  main thread, through an `events.errorMonitor` listener on the worker (CORE-1127). No message unless `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1`. Collector windows
  count the error lines they receive and list the first 10; the dashboard lists them.
- ✅ Error signatures that survive a deploy: each error a window lists, uncaught or handled, carries a versioned
  `signature` (`v1:` + SHA-256) of its class and the source file and function of its 3 innermost
  in-app frames, never a line, a column or the message, so an edit above a frame keeps the group.
  Weak signatures carry `signatureFlags` (`anonymous`, `unmapped`, `no-in-app-frames`); without
  in-app frames it falls back to file basenames. `errorSignature` and `groupErrors` (count,
  first and last seen per signature) are collector exports. The dashboard does not show it yet.
- ✅ Error frames name the source file and line: a collector with a repository root
  (`pharn-node-diagnostics serve --repo-root`, or `symbolizeErrorFrames` with the analyzer's
  `createErrorFrameSymbolizer`) maps every frame through source maps on a Worker Thread, off its
  stream pipeline, and marks it `inApp` with a repository-relative `path`, or `unmapped` at its
  built position. Not done in the agent, so it stays cheap. On a serverless function the analyzer's
  `mapErrorFramesInProcess` maps them in the function's own process; for Next.js,
  `addNextServerSourceMapsToTraces` in `next.config` ships the server chunk maps (without
  `sourcesContent`) with the function, checked on a Vercel preview (`docs/LIMITS.md` section 8).
  For an app in a folder of a monorepo, `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` (or `pharn-node-diagnostics serve --repo-subdir`)
  puts that folder before every in-app `path`, in `pharn-node-diagnostics serve`, in the observatory entry and in
  `reportNextError`, `reportError` and `wrapHandler`.
- ✅ Handled errors: `captureError(error)`, exported from `pharn-node-diagnostics/agent`, writes the same
  `error` line with origin `handled` and the trace id of the request in progress. It accepts any
  value, never throws, is a no-op while the agent is not running, queues the line without waiting on
  the output, writes the same error object once per request or `runWithTrace` call, and
  writes at most 10 lines a second (the rest counted in `dropped.errors`). For Express,
  `pharn-node-diagnostics/express` ships the error middleware; for Fastify, `pharn-node-diagnostics/fastify`
  ships a plugin; for Hono on Node.js, `pharn-node-diagnostics/hono` ships a handler for `app.onError`;
  for NestJS, `pharn-node-diagnostics/nestjs` wraps an exception filter;
  `docs/API.md` has a recipe for a Next.js `onRequestError` (with `reportNextError`). Each but Hono and NestJS has an example under
  `examples/`. The Express, Fastify, Hono and NestJS integrations leave out an error whose `statusCode` or
  `status` is 400 to 499; `reportNextError` does not. The dashboard lists handled errors with their origin.

## 3. V8 / memory deep-dive

- ✅ `v8.getHeapSpaceStatistics()` exposure through `sampleHeapSpaces()` (library API; not on the
  sample line).
- ✅ On-demand heap snapshots (`takeHeapSnapshot`, library API).
- ✅ Heap-snapshot summaries and diffing in the analyzer worker pool, with an input size cap; the
  task timeout scales with the snapshot size unless the caller sets one.
- ✅ Allocation sampling profiler capture (`sampleAllocations`, library API).
- ✅ Deoptimization detection: `pharn-node-diagnostics serve` reads the bailout lines V8 prints when the app runs with
  `node --trace-deopt` (you add the flag; Pharn Node Diagnostics never sets it). Each window's `deopts` holds the
  number of bailouts and the top 5 functions with a count and the latest reason, of at most 64
  tracked; `dropped` counts the bailouts credited to no function. Library users turn it on with
  `createNdjsonDecoder({ deopts: true })` or feed the parser (`createDeoptParser`) themselves. It is
  not an alert metric, and code V8 discards without a bailout is not counted (`docs/LIMITS.md`
  section 3).
- ✅ Stack-trace symbolization in a Worker Thread, with directory confinement (`roots`; default the working directory, `roots: null` to turn it off).

## 4. Data pipeline & export

- ✅ Agent exports data as an NDJSON stream with backpressure (stdout or a file; drop-oldest). On
  Windows, where Node writes a stdout pipe synchronously, the agent writes that pipe itself with
  asynchronous `fs.write`, so a stalled reader holds one libuv thread-pool thread instead of
  blocking the app (`docs/LIMITS.md`).
- ✅ Collector pipeline: raw samples → aggregated time windows → alerts (Transform streams via
  `stream/promises` `pipeline()`).
- ✅ Integer-math aggregation (no float drift in counters).
- ✅ Several processes on one stream (a `node:cluster` app): errors and request counts are kept from
  every process, each on the commit that process named (CORE-1127). Windows and spans follow one.
- ✅ A runtime regression tied to the commit it started on: `collector.regression` compares the
  running commit's median event-loop p99 and heap after GC with the previous commit's, over the
  windows the collector keeps, and says `regression`, `no-regression` or `not-enough-data` (under 20
  windows per commit), advisory. It compares request time the same way for each route template the
  spans carry (§2), from the medians each window keeps in `routes` (at most 64 templates per window);
  requests without a template are not compared. `pharn-node-diagnostics serve` needs `--persist` (or
  `PHARN_NODE_DIAGNOSTICS_PERSIST`) to still have the previous commit's windows after a restart.
- ✅ Shared-stdout tolerance: `createNdjsonDecoder` (bounded line memory) and the collector's record
  guard skip, and count, lines and records that are not agent data instead of failing.
- ✅ OpenTelemetry export of windows (metrics) and spans (traces) as OTLP/HTTP JSON, in
  `pharn-node-diagnostics/otel`, outside the agent core. Batched sends, a bounded drop-oldest queue with
  counted and reported loss, timeouts, no redirects, bounded `close()`. Bodies are gzipped for
  pharn.dev by default, and elsewhere with `compression: 'gzip'` or `OTEL_EXPORTER_OTLP_COMPRESSION`.
- ✅ OTLP from the command line (CORE-1128): `pharn-node-diagnostics serve --otlp-endpoint <url>` (or
  `OTEL_EXPORTER_OTLP_ENDPOINT`, with `OTEL_EXPORTER_OTLP_HEADERS`) sends windows and spans to a backend,
  and `--otlp-observatory` (or `PHARN_NODE_DIAGNOSTICS_OBSERVATORY=1`) with `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` sends them to pharn.dev in
  the `metadata` profile; the key alone does not. The pharn.dev address is provisional until its OTLP
  intake exists. `--otlp-endpoint` next to the opt-in is a usage error.
  `otlp.sent` and `otlp.dropped` are on the `counts:` line.
- ✅ Every window field but the backpressure hotspots, `dropped`, `errors`, `suspended`, `deopts` and
  `routes` exported as an OTLP metric: event loop lag and memory gauges, GC count, counts by kind and
  pause, backpressure events and stalls, and the window's sample and late-sample counts (maxima and last
  values as gauges, per-window totals as delta sums; the list is in the README). Metrics carry the
  resource attributes `service.name`, `service.version` when set, `service.instance.id` (a per-process
  UUID, or `serviceInstanceId`), `host.name` and `process.pid`, and `vcs.ref.head.revision` when every
  window of the request names the same commit (spans the same, beside `service.name` and
  `service.version`). The name and version come from `OTEL_SERVICE_NAME` and
  `OTEL_RESOURCE_ATTRIBUTES` (CORE-1132); the `serviceName` option wins.
- ✅ OTLP `metadata` profile (CORE-1130), on both exporters: no request path, host name or pid, and
  spans named by method and by a route template that does not look private; a `commit` that is not one
  is left out, and a `serviceInstanceId` that is not a UUID of version 4, 5, 7 or 8 goes as a hash.
  Forced, whatever the endpoint, once the process has a pharn.dev key, in the environment or passed in
  code. A test plants secrets, emails, tokens and paths in requests, a declared route and errors and
  finds none in any OTLP or pharn.dev body.
- ✅ The pharn.dev link inside a server's process: `node --import pharn-node-diagnostics/observatory` with
  `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` runs the agent, and the collector and exporter in one worker thread, with no pipe,
  no second process and nothing on stdout. Error frames are mapped with the source maps next to the
  built files, and the last errors are sent before the process exits, for at most 2 seconds. Without a
  key it starts nothing.
- ✅ Optional link to pharn.dev, in `pharn-node-diagnostics/pharn`, outside the agent core: off until a
  key is set (`pharn-node-diagnostics serve` reads `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`), it groups each 10 s interval's errors by
  signature and sends one request with, per group, class, code, origin, frames (repository-relative
  path, line, column, function; function name only for a frame that is not in-app), commit, count,
  first and last seen, and the Node.js version, built from an allow-list and checked against
  `docs/schema/production-errors.v1.json` (or, when set, version 2, which adds a batch id and the
  Pharn Node Diagnostics version and names the app's own Node.js version). Each request also says, per commit, how many requests
  the commit served, from the agent's request counter (CORE-1147; from an older agent, its spans, a
  lower bound when it dropped any), so a commit with requests and no errors is reported too
  (CORE-527). Never messages, stack text, request paths or absolute
  paths. HTTPS only, no redirects, a bounded queue with retries and backoff, a 5-minute pause after
  a 401, and `pharn.dropped` on the `counts:` line. A key with neither `--repo-root` nor
  `PHARN_NODE_DIAGNOSTICS_REPO_ROOT` gives one warning at start, and `noInAppFrames` counts the accepted requests
  that carried errors but no in-app frame. The payload builder and a one-request sender are
  exported for an in-process reporter, and `reportNextError` is that reporter for Next.js
  `onRequestError` on a serverless function: an error leaves at once and its repeats within a
  second as one group with their count, at most 10 requests in flight, a pause after a network error, a
  timeout, a 5xx, a 408 or a 429 and the errors sent again after it, handed to the platform's
  `waitUntil` (`@vercel/request-context`) and never awaited by the hook, the commit from
  `VERCEL_GIT_COMMIT_SHA`, frames mapped in-process to their source path and line when the chunk
  maps were shipped (`addNextServerSourceMapsToTraces`), else at their built position flagged
  `unmapped`, nothing sent from a
  non-production `VERCEL_ENV` without its own preview key; it starts neither sampler nor tracing.
  In a process that runs the agent it also records the error there with its route template, and under the
  observatory entry it leaves the send to that one while its agent takes errors (CORE-1151).
  `countRequest()`, called once per request, gives such a deploy an error rate: the instance's
  request count goes with the next error, or on its own at most once a minute (CORE-1140).
  For a function without Next.js, AWS Lambda first, `wrapHandler(handler)` counts each invocation and
  reports the error it throws, and `reportError(error)` reports one the handler caught; the request is
  waited for before the handler returns, by the wrapper where there is one, since the instance is
  frozen then (CORE-1152). It was tested against a local intake, not on AWS.
- ✅ Redacted error messages, off by default: with `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES=1`, a key and
  `PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL`, and the app run with `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1`, `pharn-node-diagnostics serve` sends
  the first message of each error group in each 10 s window to that address, as OTLP log records with
  the group's signature and commit. Known secrets, labelled values and long numbers are masked, and most
  other identifiers become HMAC ids. Some stay readable, such as a user name of plain letters:
  [`docs/LIMITS.md`](./docs/LIMITS.md) §6 (CORE-1136).

## 5. Dashboard

- ✅ Lightweight UI: vanilla JS, no framework, no bundler. Started from the command line with
  `pharn-node-diagnostics serve`, or from code with `createDashboardServer`.
- ✅ Live updates over SSE (Server-Sent Events), bounded per client.
- ✅ Views for event loop lag, memory, GC, backpressure, uncaught errors, alerts, deoptimizations and traces. The Backpressure view
  shows the latest window's stall count, total and maximum stall, and its top 5 call sites.
- ✅ Recent trend per card: the page keeps the last 300 windows it received and draws a sparkline
  of event loop p99, heap used and RSS, GC total pause, and backpressure total stall, labelled with
  the line's maximum. The figures show the latest window unless a range is picked.
- ✅ Trace detail / waterfall view of recent requests.
- ✅ The header shows the short sha of the commit the latest window's process ran, or "commit
  unknown" when it named none.
- ✅ With the pharn.dev link on, the header counts the accepted requests that carried errors but no
  in-app frame, once there is one.
- ✅ A dashed line on every sparkline marks the window where the commit changes, and "Since the
  last commit change" lists the collector's advisory commit comparison, with a verdict per route
  template.
- ✅ Time-range scrubbing of recent windows: drag across any sparkline, or move the two handles under
  "Time range" with the pointer or the keyboard, and every card shows the figures of the picked
  windows. The p99 is the highest window p99, memory shows the peaks, GC and backpressure are summed,
  and call sites are merged. Live updates keep arriving; "Back to live" returns to the latest window.
  With `--persist`, "Load older windows" fetches up to 300 earlier windows at a time from the file.
- ✅ Exposure/auth model: loopback without a token, any other bind requires one; `Host`/`Origin`
  allowlist (`allowedHosts`); a `/login#token=` fragment link exchanged once through `POST /session` for an `HttpOnly`, `SameSite=Strict` cookie;
  `Authorization: Bearer` for API clients.

## 6. Custom diagnostic rules (plugin runner)

- ✅ User-supplied rules, e.g. "flag an event loop lag over 50 ms for 3 windows in a row".
  `pharn-node-diagnostics serve --rules <file>` (repeatable; a `.js` rule, or a `.json` file that sets up bundled
  rules) runs them each time a window closes, over the newest 300 windows, and raises new findings
  as `kind: 'rule'` alerts on stderr, on the dashboard and, through the collector's `rules` option,
  in every sink. Rules never hold back the windows; one that fails 3 times in a row is turned off.
  `runner.run(source, windows)` and `runRules(runner, rules, windows)` run rules over windows you
  pass in and return the findings to their caller.
- ✅ Rules execute in `isolated-vm` in a child process with a **hard memory limit and timeout**,
  and capped results (`maxFindings`, `maxResultBytes`).
- ✅ A small bundled rule library (event loop lag, GC pause share, heap growth).
- 🟡 Node Permission Model. The agent runs under `--permission` with file system grants only, except
  `sampleAllocations`, which uses `node:inspector` and is refused unless your Node release offers
  `--allow-inspector` and you pass it (no Node 22 release does). The sandbox child inherits the
  host's permission flags. Pharn Node Diagnostics does not turn the permission model
  on for you; you start Node with it. See `docs/PERMISSIONS.md`.

## 7. Analysis (Worker Threads)

- ✅ Heap-snapshot analysis off the monitored event loop, streamed, with `resourceLimits` on every
  worker.
- ✅ Worker pool for parallel profile processing (bounded queue, task timeout, crashed workers
  replaced).

## 8. Alerting

- ✅ Window-based alerts emitted from the pipeline.
- ✅ Alert thresholds configurable per metric (`>` or `>=`, optionally for N consecutive,
  adjacent windows; no hysteresis, see `docs/LIMITS.md` §3).
- ✅ Alerts from the command line: `pharn-node-diagnostics serve --alert '<metric><op><threshold>[:<windows>]'`
  (repeatable; the rule id is the flag text) prints one stderr line when a rule fires and one when
  it resolves, and the dashboard's Alerts panel shows them. The threshold takes `ms` or `s` for
  time metrics and `MiB` or `GiB` for memory metrics. For example
  `--alert 'eventLoop.p99>50ms:3'` or `--alert 'memory.rssLast>=512MiB'`. No sink flags: use the
  collector API for stdout, file or webhook sinks.
- ✅ Alerts from your own rules: `pharn-node-diagnostics serve --rules <file>` (§6).
- ✅ Alert sinks: stdout / file / webhook. Webhook uses Node core `fetch` only, never follows
  redirects, and has a bounded `close()`. Its optional `headers` (for example
  `{ authorization: 'Bearer …' }`) go on every request; they are checked when the sink is created,
  `content-type` is reserved, and header values never appear in an error. A URL with a username
  or password is refused when the sink is created (put credentials in `headers`); a failed
  delivery names the origin and a fixed reason or network error code, never the path, query or a
  header value. The OTLP exporters apply the same rules to their `url` and `headers`, and also
  reserve `content-encoding`.

## 9. Persistence

- ✅ In-memory ring buffers of recent windows, alerts and spans.
- ✅ Opt-in disk persistence of recent windows: an append-only NDJSON file capped at `maxBytes`
  (compacted to the newest windows that fit in half of it), restored on start, created with mode
  `0600`. Written off the critical path through a bounded drop-oldest queue (`maxQueueSize`,
  default 1024) with `dropped` and `failed` counters on `collector.persistence`, drained on
  `close()`. A persistence failure is counted in `failed` and reported as one process warning per
  run of consecutive failures; it is never fatal to windows, alerts or `consume()`. Older windows
  can be read back from the file (`collector.persistence.readBefore()`, `GET /windows`).

## 10. Examples (ship with the repo)

- ✅ `examples/express-app` — agent in the app, collector and dashboard in a second process.
- ✅ `examples/fastify-app` — a Fastify app with the plugin of `pharn-node-diagnostics/fastify`.
- ✅ `examples/nextjs-app` — a Next.js `onRequestError` hook with `reportNextError`, on a server and, in
  `serverless/`, on a serverless function.
- ✅ `examples/worker-pool` — Worker Threads, a heap snapshot and analysis on the analyzer pool.

## 11. Measurement

- ✅ `bench/overhead.mjs` (agent-on versus agent-off) and `bench/soak.mjs` (leak checks under
  load), run nightly. The benchmark fails the nightly run on an exceeded budget; nothing gates a
  merge or release.

---

## Out of scope — by identity, not by timeline

These stay out even in the full build, because they contradict what Pharn Node Diagnostics _is_
(lightweight, dependency-free, local-first). Cutting them is not deferral:

- A hosted/SaaS backend or a required external collector service. The optional link to pharn.dev,
  off without a key, is not one: Pharn Node Diagnostics is the Node.js client of pharn-observatory
  ([`docs/decisions/0003-OBSERVATORY-CLIENT.md`](./docs/decisions/0003-OBSERVATORY-CLIENT.md)).
- A heavy framework-based dashboard or a build step for the UI.
- Pulling any third-party APM/agent SDK into the agent (`src/agent`).
