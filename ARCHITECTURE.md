# Pharn Node Diagnostics — Architecture

This document is the "how it fits together" companion to `CLAUDE.md`. Read
`CLAUDE.md` first for rules and constraints.

---

## Mental model

Only the agent runs **inside** the process you want to observe. It samples, traces and writes
NDJSON to stdout or a file; it starts no server. Everything else is a library you wire to that
stream: the collector aggregates it, the dashboard serves the collector's output to a browser, and
the OpenTelemetry exporters receive the collector's windows and spans once your code (or `pharn-node-diagnostics serve`
with an OTLP endpoint) subscribes them, and the plugin runner runs rules over
the windows the collector or your code hands it. You can run those in the
monitored process, but the usual setup runs them in a second process that reads the app's stdout,
so aggregation and serving never use the app's event loop. `pharn-node-diagnostics serve` (`src/cli`) is that second
process for the collector and dashboard, for the plugin runner with `--rules`, and for the OpenTelemetry
exporters with `--otlp-endpoint` or `--otlp-observatory`; `examples/express-app` wires the same libraries by hand,
with an alert rule.

One entry needs no second process: `pharn-node-diagnostics/observatory` (`src/observatory`, opt-in, off
without a pharn.dev key) starts the agent with an output in memory, and runs the collector and the
pharn.dev exporter in one worker thread of the app's process, still off its event loop.

```
┌──────────────── monitored Node.js process ─────────────────┐
│ user app code (no instrumentation required)                │
│                                                            │
│ pharn-node-diagnostics/agent  (Node core only)                              │
│  ├─ HTTP tracing: diagnostics_channel + Server#emit wrap,  │
│  │  AsyncLocalStorage → traceId per incoming request, and  │
│  │  a client span per HTTP request sent while serving it   │
│  ├─ samplers: event loop delay, memory,                    │
│  │  GC (PerformanceObserver), backpressure probe           │
│  ├─ library API: heap spaces, heap snapshot, allocation    │
│  │  sampling, --trace-deopt line parser                    │
│  ├─ uncaughtExceptionMonitor listener, and errorMonitor on │
│  │  each worker thread → one error line, written           │
│  │  synchronously before the process exits                 │
│  ├─ captureError(): a handled error line (rate-capped),    │
│  │  queued in the sample lane                              │
│  ├─ route template per request, from pharn-node-diagnostics/   │
│  │  express, /fastify, /hono or /nestjs (opt-in), on       │
│  │  spans, errors                                          │
│  └─ NDJSON exporter: sample lane + span lane, each bounded │
│     drop-oldest, one pipeline() to stdout or a file, or    │
│     with pharn-node-diagnostics/observatory to its worker      │
│     thread: collector + pharn.dev exporter, no stdout      │
└─────────────────────────────┬──────────────────────────────┘
                              │ NDJSON (sample lines carry dropped counters)
                              ▼
┌──── collector / dashboard process (pharn-node-diagnostics serve, or your own) ────┐
│ pharn-node-diagnostics/collector                                                    │
│  └─ pipeline(): spans → ring buffer │ samples → windows →          │
│     alerts → sinks (stdout/file/webhook)                           │
│        │ windows ─▶ persistence queue (opt-in, bounded,            │
│        │            drop-oldest) → append-only file                │
│        │ subscribe()                                               │
│        ├─▶ pharn-node-diagnostics/dashboard: HTTP server, static UI, SSE /events    │
│        ├─▶ pharn-node-diagnostics/otel: OTLP/HTTP JSON metrics and traces (opt-in)  │
│        └─▶ pharn-node-diagnostics/pharn: error groups to pharn.dev (opt-in, a key)  │
│                                                                    │
│ pharn-node-diagnostics/plugin-runner (opt-in): rules over closed windows, findings │
│ raised as alerts (pharn-node-diagnostics serve --rules) or returned to your code  │
│  └─ child process → isolated-vm (memory + time limit)              │
│                                                                    │
│ pharn-node-diagnostics/analyzer (independent): Worker Thread pool for heap-snapshot │
│ summaries/diffs and stack-trace symbolization; error frames when   │
│ the collector is given a symbolizer (pharn-node-diagnostics serve --repo-root)    │
└───────────────────────────────┬────────────────────────────────────┘
                                │ SSE
                                ▼
                        browser dashboard
                     (vanilla JS, no bundler)
```

---

## Data flow, step by step

1. **Collection (agent).** `import 'pharn-node-diagnostics/agent'` (or `--require`/`--import`) starts one agent
   per process, in the main thread only: worker threads run the preload too but are not sampled
   (the main thread's agent records an error that ends one), and each forked or cluster child runs its own agent. Every line carries the writer's
   `pid`. Tracing subscribes to the `http.server.request.start` and
   `http.server.response.finish` diagnostics channels and wraps `Server.prototype.emit` for
   `node:http` and `node:https`, so each request's handler runs inside an `AsyncLocalStorage`
   context holding its trace id. While an OpenTelemetry span is active, its trace id is reported
   instead: `src/agent/otel-api.ts` reads it from the global of `@opentelemetry/api` when an error is
   recorded, `currentTraceId()` is called or the app sends an HTTP request, never per request received.
   The requests the app sends inside a trace get a client span (`src/agent/http-client-tracing.ts`):
   six more diagnostics channels, three of Node's HTTP client and three of `undici`, which is behind
   `fetch`, say when one starts, gets its response headers or fails. Its parent is the request's own
   span, whose id is made at the first such call. A request to a host in `traceparentHosts` (none by
   default) also gets a `traceparent` header with that client span's id, unless it has one already or
   an OpenTelemetry tracer provider is registered. A second subscriber of
   `http.server.request.start` only counts requests, with tracing on or off. A sampler controller
   ticks every `intervalMs`: event loop delay
   (`monitorEventLoopDelay` at an explicit 10 ms resolution, which is subtracted so the values are
   delay beyond the timer interval; a tick after the process was stopped carries `suspendedMs`
   instead of event loop figures, see `docs/LIMITS.md` §9; above a 20 ms interval each tick reads
   its samplers only once the histogram's own timer has recorded after it, so a stall the tick ran
   behind is not reset away), `process.memoryUsage()`, GC entries
   from a `PerformanceObserver`, and the backpressure probe, which wraps `write` on the
   `Writable`, `Duplex` and `http.OutgoingMessage` prototypes and records where writes return
   `false` and how long until `drain`, `finish` or `close`. User code is never edited. An
   `uncaughtExceptionMonitor` listener (never `uncaughtException` or `unhandledRejection`, which
   would change whether the process dies) turns an uncaught exception or unhandled rejection into
   one `error` line: class, the class names of up to 3 causes, `code`, origin, frames parsed from the stack string with fixed bounds,
   the trace id from `AsyncLocalStorage` and a timestamp, written synchronously outside the lanes.
   Node gives a worker thread's error to the app's `error` listener alone, so the agent subscribes to
   the `worker_threads` diagnostics channel and adds an `events.errorMonitor` listener to each new
   worker: it runs before the app's listeners and does not count as one. An error object seen there
   and passed on to `uncaughtExceptionMonitor` is written once.
   An error the application handled reaches the agent only when the application passes it to
   `captureError` (from a framework's error handler): the same line with origin `handled`, queued
   in the sample lane (the process is not exiting), at most 10 a second, the rest counted in the
   sample line's `dropped.errors`. It is found through a `globalThis` symbol, so a copy loaded
   through the other module format reaches the agent the first copy started. A framework integration
   (`src/express`, `src/fastify`, `src/hono`, `src/nestjs`) can also name the route that serves a request; the agent
   writes it as `route` on the request's span and errors (see "Framework integrations" below).
2. **Transport out of the agent.** Each tick drains the span buffer (`spanBuffer`, default 1024 spans) into the span
   lane (or discards those spans, uncounted, while an OpenTelemetry tracer provider is registered and
   `spansWithOtel` is off; the first time, one warning on stderr says so), then queues one sample line in
   the sample lane. Both lanes are bounded by
   `queueBound` and drop their oldest line when full; sample lines are always written before span
   lines, so
   spans cannot evict samples. One header line with the process's Node.js version and, when a commit
   is set (`PHARN_NODE_DIAGNOSTICS_COMMIT`, the revision in `OTEL_RESOURCE_ATTRIBUTES`, or a variable a hosting
   platform sets), the commit (or the count of a value that is not one) comes before them: queued at
   start when a commit is set, else held and written with the first queued line, so a process that
   ends before it writes no header line.
   One `stream/promises` `pipeline()` writes to stdout or a file without ever making the app wait.
   Every sample line carries cumulative `requests` (HTTP requests received) and
   `dropped: { samples, spans }` counters.
3. **Aggregation (collector).** `createNdjsonDecoder()` turns the byte stream into parsed objects
   with bounded memory per line, skipping and counting lines that are not JSON objects
   (`invalid`) or are longer than `maxLineBytes` (`oversized`). With `deopts: true`, as in
   `pharn-node-diagnostics serve`, it also emits one object per V8 `--trace-deopt` bailout line, which the window
   aggregator adds to a bounded tally that the next window to close takes as its `deopts`.
   `collector.consume()` takes any parsed records and runs a `pipeline()` of Transform streams. A
   record guard comes first: it forwards sample, span and error records and those deopt objects,
   reads each process's commit from its header line (the collector attaches it to every window, span,
   error and request count it keeps from that process, and hands the followed process's line to
   `header` listeners), and skips and counts the rest in `collector.ignored`, as `foreign` (not
   agent data) or `malformed` (agent-shaped but unusable), with an optional
   `onIgnored` hook. A sample whose `timestamp` is not a safe integer, or is more than 24 hours
   ahead of the collector's `Date.now()`, is `malformed`. Each run's windows and spans follow the
   first `pid` it sees on any line: a sample or span with another `pid` is `other-process`, and
   the run emits one process warning naming how many other processes it skipped; samples and spans
   without a `pid` (an older agent) pass. Errors and headers of every process are used. What a run
   knows about each process, its commit and its request count, is in `src/collector/run-processes.ts`:
   the followed one, plus at most 1024 others, the least recently heard from dropped first. The guard
   also reads each sample's `requests`, whatever process wrote it; the increase goes to the listeners' `requests` callback (an older agent's spans are counted instead). A header
   line starts that count from 0; without one, the first sample is the starting point. A span counts
   on its own only before the first sample, or when its request started after the latest one (a
   clean exit's last spans), and never when it is a client span. Windows follow sample timestamps: a sample up to 60 windows older than
   the open window is counted in its `late` and dropped, and one more than 60 windows older (a clock
   stepped back) emits the open window and restarts aggregation at the sample's time, so window
   `start` values are then not monotonic. A span with a
   route template also passes through the guard, in stream order, to a bounded tally that the next
   window to close takes as its `routes` (median request time per template), which the commit
   comparison (`collector.regression`) reads. Then span
   records go to a ring buffer, samples become fixed time windows with integer math (an error
   record is counted, and listed up to 10 per window, in the window open when it arrives; with a
   `symbolizeErrorFrames` function, an error is first taken off the stream, its frames mapped to
   source positions on the analyzer's worker, and pushed back when they return, so it lands in the
   window open then, and a pending one never holds back the records behind it), windows go to
   the alert evaluator and, when persistence is on, into a bounded queue (`persist.maxQueueSize`, default 1024) that is appended to a file one window at a time in
   emission order, and alerts go to the sinks. A slow disk drops the oldest queued windows, counted
   in `collector.persistence.dropped`, instead of slowing the pipeline; a persistence failure
   (restore, append or compaction) is counted in `failed` and reported as one process warning per
   run of consecutive failures, never fatal: it neither stops the pipeline nor rejects `consume()`.
   Compaction keeps the newest windows that fit in half of `maxBytes`; `close()` and the end of
   `consume()` wait for the queue to drain, and `close()` stops accepting windows first. Ring buffers bound windows, alerts and spans. The wiring is
   `pipeline(input, createNdjsonDecoder(), (records) => collector.consume(records))`.
4. **Delivery (dashboard).** `createDashboardServer({ collector, host, port })` subscribes to the
   collector and serves the UI and an SSE endpoint. Each SSE client has its own bounded queue; a
   stalled client loses its oldest events, never the server's memory. When the collector persists
   windows, `GET /windows?before=<ms>` reads up to 300 older ones from the file, one read at a time.
5. **Export and rules (optional).** `pharn-node-diagnostics/otel` exporters do not subscribe themselves: your code
   calls `collector.subscribe(exporter.listener)`, and they send windows as OTLP metrics and spans
   as OTLP traces. `pharn-node-diagnostics serve` does it for one destination, when an endpoint is set or the
   observatory is opted into (`src/cli/otlp-options.ts`). `pharn-node-diagnostics/pharn`'s exporter subscribes the same way (`pharn-node-diagnostics serve`
   does it when `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` is set): its listener's `error` callback sees every error the
   collector keeps, after symbolization, and its `requests` callback the request counts; it groups
   each interval's errors by signature in bounded memory, and sends one allow-listed request per
   interval to pharn.dev, one at a time, through a bounded drop-oldest queue. It runs beside the
   collector: in the process of `pharn-node-diagnostics serve`, or in the worker thread of
   `pharn-node-diagnostics/observatory`. There the agent hands its lines over in batches, one on its way at
   a time, from a queue of 256 that drops the oldest; an uncaught error is queued before the listener
   returns, and the process's exit waits up to 2 seconds for the thread to send what is left. The same payload builder and one-request sender are
   exported for an in-process reporter where there is no pipe (a serverless function), and
   `reportNextError` is that reporter for Next.js `onRequestError`: in the app's process, a
   request at once for a new error and one more for its repeats within a second, handed to the
   platform's `waitUntil` and never awaited by the hook. `countRequest` counts the instance's requests,
   which go with the next error or on their own at most once a minute. `reportError` and `wrapHandler`
   (`src/pharn/serverless.ts`) do both for a function without Next.js, such as AWS Lambda, and wait for
   the send before the handler returns. In a process that runs the agent, `reportNextError` also hands it
   the error and the route template. Under `pharn-node-diagnostics/observatory`, which marks the process
   (`src/shared/observatory-mark.ts`), it leaves the send to that thread while the agent takes errors
   (`capturesErrors` in `src/agent/capture-error.ts`), and sends the error itself when it does not. All use the one send in
   `src/pharn/in-process.ts`, which also counts the repeats, limits the requests in flight, and after a
   failure worth another attempt puts the errors back and pauses. It imports agent files (the error
   record and commit readers) but not the agent entry, so it starts no sampler and no request tracing.
   `pharn-node-diagnostics/plugin-runner` runs
   rules in a sandboxed child process. The collector schedules them when it is given `rules`, each an
   id and a `run` function (`pharn-node-diagnostics serve --rules` builds them from a plugin runner): when a window
   closes, every rule runs over the newest 300 windows, beside the pipeline and one run at a time, so
   aggregation never waits for a rule. Windows that close during a run go to the next one. New
   findings become `kind: 'rule'` alerts, and a rule that fails 3 times in a row is turned off
   (`src/collector/rule-runs.ts`). Your code can also call `runner.run(source, windows)` or
   `runRules(runner, rules, windows)` with windows it chose; those results come back to that caller
   only.
6. **Heavy analysis (analyzer).** Heap-snapshot summaries and diffs and stack-trace symbolization
   run in a Worker Thread pool with `resourceLimits`, a task timeout and input size caps, so the
   calling event loop is never blocked. The analyzer has no coupling to the other modules; you call
   it on files you choose, or hand `createErrorFrameSymbolizer(...).symbolize` to a collector as
   its `symbolizeErrorFrames`. One exception runs on the caller's thread: on a serverless function,
   where there is no worker pool or collector, `mapErrorFramesInProcess` maps an error's frames
   (the observatory calls it too, in its own worker thread) through the map next to each chunk (the map-reading code is shared with the worker,
   `src/analyzer/source-map-file.ts`), and `addNextServerSourceMapsToTraces`, a Next.js build step,
   ships those maps with the function (`docs/LIMITS.md` section 8).

---

## Module boundaries (who may import what)

- `src/agent` (`pharn-node-diagnostics/agent`) — Node core only. **No imports from other modules, no
  third-party deps** (an ESLint rule enforces this).
- `src/collector` — consumes agent output; owns the stream pipeline.
- `src/analyzer` — Worker Threads; pure CPU work, no app coupling. The in-process frame mapper for
  serverless functions and the Next.js source-map build step are the only code that reads maps
  outside a worker.
- `src/dashboard` — SSE server + static UI; reads from collector output, plus the pharn.dev link's
  `noInAppFrames` count when its caller passes the link in. It never imports `src/pharn`.
- `src/plugin-runner` — isolated-vm sandbox; reads aggregated data only. The collector never imports
  it: it takes each rule as a function.
- `src/otel` (`pharn-node-diagnostics/otel`) — opt-in OTLP/HTTP JSON metrics and trace export; Node core only,
  reads collector output. The agent never imports it. It reads the service name and version from the
  OpenTelemetry variables through `src/agent/otel-env.ts`. A pharn.dev key, in the environment
  or passed to `src/pharn`, forces its `metadata` profile (no request path, host name or pid), and so
  does an endpoint on pharn.dev. It does not import `src/pharn`: the two meet in
  `src/shared/pharn-key.ts`.
- `src/pharn` (`pharn-node-diagnostics/pharn`) — the opt-in link to pharn.dev
  ([`docs/decisions/0001-PHARN-DEV-LINK.md`](./docs/decisions/0001-PHARN-DEV-LINK.md); Pharn Node Diagnostics as the
  Node.js client of pharn-observatory:
  [`docs/decisions/0003-OBSERVATORY-CLIENT.md`](./docs/decisions/0003-OBSERVATORY-CLIENT.md)): payload
  builder, sender and collector listener. Node core and this package's own files only (it reuses
  the collector's error signature and request helpers, and `src/otel`'s batch queue for the redacted
  error messages, `content-exporter.ts`, off by default); an ESLint rule enforces this. The agent never
  imports it, and a test reads the built agent to prove it holds no code that opens a connection.
- `src/express` (`pharn-node-diagnostics/express`) — the opt-in Express middlewares. Imports agent files
  only, never Express or its types; an ESLint rule enforces this. The agent never imports it.
- `src/fastify` (`pharn-node-diagnostics/fastify`) — the opt-in Fastify plugin, under the same rule: agent
  files only, never Fastify or its types.
- `src/observatory` (`pharn-node-diagnostics/observatory`) — the opt-in in-process mode. Imports Node core,
  agent files, the collector, the analyzer, `src/pharn` and `src/shared`; an ESLint rule enforces this. It
  starts the agent through `src/agent/auto-start.ts`, never through the auto-starting
  `src/agent/auto.ts`. All its network code runs in `workers/observatory.worker.ts`. Nothing imports it.
- `src/hono` (`pharn-node-diagnostics/hono`) — the opt-in handler for Hono's `app.onError`, on Node.js,
  under the same rule: agent files only, never Hono or its types.
- `src/nestjs` (`pharn-node-diagnostics/nestjs`) — the opt-in wrapper for a NestJS exception filter, under the
  same rule: agent files only, never `@nestjs/*` or its types.
- `src/cli` — the `pharn-node-diagnostics` executable (`pharn-node-diagnostics serve`). Node core plus the collector, dashboard,
  analyzer, otel, pharn and plugin-runner entrypoints (`../collector/index.js`, `../dashboard/index.js`,
  `../analyzer/index.js`, `../otel/index.js`, `../pharn/index.js`, `../plugin-runner/index.js`) and `src/shared` only; an ESLint rule enforces this. The
  plugin runner is there for `--rules`; without `isolated-vm` installed only that flag fails. The OTel exporters are
  created only when an endpoint or the observatory opt-in is set. The analyzer is there for error frame
  symbolization (`--repo-root`): the collector takes a symbolizer function and imports nothing from
  the analyzer, so the CLI, or your own code for an in-process collector, wires the two together.
  Nothing imports it, and the agent's ESLint rule rejects any import of it.

`async_hooks` is imported in exactly one file: `src/agent/context.ts`.

`src/shared` holds Node-core-only helpers that more than one module needs. The analyzer, the
observatory and the plugin runner use `module-directory.ts` to find their bundled worker and child files. `src/pharn` uses
`pharn-key.ts` to mark the process as having a pharn.dev key, and `src/otel` and `src/cli` to ask whether it
has one. Those two use `pharn-host.ts` to tell whether an endpoint is on pharn.dev, which gets metadata
only. `src/pharn` and `src/otel` use `looks-like-secret.ts` to keep token-like text out of what they send. `src/cli`, `src/pharn`
and `src/observatory` use `repo-subdir.ts` to put the app's folder in a monorepo before each in-app path,
after source mapping and before any signature. `src/cli` and `src/pharn` also use `https-or-loopback.ts` to
check an address a pharn.dev key is sent to, and `same-endpoint.ts` to refuse the error groups' address for
redacted messages: `src/pharn` the default one, `src/cli` also the one set with `PHARN_NODE_DIAGNOSTICS_PHARN_URL`. `src/otel` and `src/pharn` take the `user-agent` they send from
`sdk.ts`, which holds this package's name and version. `src/shared` is not an
`exports` subpath, and the agent never imports it.

Other modules may import agent files directly (the collector, dashboard and otel share
`src/agent/bounded-queue.ts`); the agent never imports theirs.

---

## Framework integrations

The agent knows no framework. An integration is a module of its own that runs in the monitored
process and hands the agent two things: the error a framework caught, and the route template of the
request. `src/express`, `src/fastify`, `src/hono` and `src/nestjs` are such modules; `reportNextError` in
`src/pharn/next.ts` does the same for Next.js. Any integration follows this contract:

- **Import only `captureRequestError` or `captureError` (`src/agent/capture-error.ts`) and `recordRoute`
  (`src/agent/record-route.ts`)**, never the agent entry (which starts the agent), the framework or
  its types. The framework's objects are described by the few fields that are read.
  `captureRequestError` and `recordRoute` are internal: neither is an export of
  `pharn-node-diagnostics/agent`. `src/pharn` also sends errors itself, so it imports more than these.
- **Call `recordRoute(request, source)` early, with the request object the `node:http` server
  emitted**, not a wrapper (`request.raw` in Fastify). The agent finds the request's trace from it, so
  the async context does not matter. `source` is a function that returns the template or `undefined`.
  The agent calls it when it writes the request's span or one of its errors, so it may be registered
  before the framework has matched a route, and drops it when the span is written. After that, or for
  an object the agent did not see, the call does nothing. No `finish` or `close` listener is needed.
  `src/hono` and `src/nestjs` have no middleware and call it from the error handler, so only failed
  requests get a route.
- **Return only the pattern the developer declared, never text from the request.** When the framework
  offers part of the route only as request text, leave that part out and document it. Return
  `undefined` when no route matched. A NestJS filter is not told which controller or handler failed
  (`getClass()` and `getHandler()` give `null` in a filter), so `src/nestjs` reads the router's pattern,
  which Nest composes from the paths of the two. The agent ignores a value that is not a string, an empty one and
  a source that throws, and cuts the rest to 256 characters.
- **Then call `captureRequestError(error, request)`** and pass the error on: the framework's own
  handling must not change. The line gets the request's trace id and route in any async context; once
  the request's span is written, or for an object the agent did not see, it uses the current trace.
  `src/nestjs` passes an empty object where Nest has no request (a GraphQL resolver). The call leaves
  out an error whose `statusCode` or `status` is 400 to 499, so an integration adds no filter of its own.
- **For a framework that does not hand over that request** (Next.js `onRequestError`), call
  `recordRoute(undefined, source)`, then `captureError(error)`: both go to the trace of the current
  async context, so the hook must run in the request's. Outside any trace the route goes nowhere and
  the line has no trace id. `source` must hold nothing of the request: it may be kept after the span is
  written. A Lambda handler has no route.
- **Do nothing while the agent is off.** `captureRequestError`, `captureError` and `recordRoute` are
  no-ops then, so an integration needs no check. They find the running agent through a `globalThis` symbol, so either
  module format works.

What each records for each kind of route is in `docs/API.md`:
[`pharn-node-diagnostics/express`](./docs/API.md#pharn-node-diagnosticsexpress),
[`pharn-node-diagnostics/fastify`](./docs/API.md#pharn-node-diagnosticsfastify),
[`pharn-node-diagnostics/hono`](./docs/API.md#pharn-node-diagnosticshono) and
[`pharn-node-diagnostics/nestjs`](./docs/API.md#pharn-node-diagnosticsnestjs).

---

## Performance contract

- The agent's presence must add negligible overhead to the monitored process. This is measured,
  not assumed: `bench/overhead.mjs` runs agent-on versus agent-off on HTTP workloads, and
  `bench/soak.mjs` runs every module under load and fails on heap growth or leaked workers and
  child processes. A nightly workflow (`.github/workflows/nightly.yml`) runs both. The benchmark
  covers the paths where the cost is: a 256 KiB response whose `write()` returns false (the
  backpressure probe's stall path), and agent output into a pipe that another process reads, as
  well as into a file.
- The benchmark is a soft check, not a gate. `bench/README.md` records three budgets (`full` and
  `observatory` against `none` on `trivial`, and `full` on `outbound`: CPU µs per request at most +25%), and the nightly benchmark
  fails on one only when every round of that variant is over every `none` round by more than the budget. The nightly workflow
  is not a required check, so a failure alerts without blocking a merge or a release; no overhead
  threshold gates either.
- Backpressure is honored end to end: the agent drops and counts instead of waiting, the
  collector's persistence queue drops its oldest windows instead of slowing the pipeline, and the
  dashboard drops per client instead of buffering without limit.

---

## Build & module setup

- One npm package (`pharn-node-diagnostics`); the twelve modules live under `src/` and are exposed as subpath
  exports (`pharn-node-diagnostics/agent`, `pharn-node-diagnostics/collector`, `pharn-node-diagnostics/analyzer`, `pharn-node-diagnostics/dashboard`,
  `pharn-node-diagnostics/plugin-runner`, `pharn-node-diagnostics/otel`, `pharn-node-diagnostics/pharn`, `pharn-node-diagnostics/express`, `pharn-node-diagnostics/fastify`, `pharn-node-diagnostics/observatory`,
  `pharn-node-diagnostics/hono`, `pharn-node-diagnostics/nestjs`).
- `tsconfig.base.json` (strict) shared by two builds: `tsconfig.esm.json` →
  `dist/esm`, `tsconfig.cjs.json` → `dist/cjs` (`npm run build`). `scripts/build.mjs` writes the
  version in `package.json` into both copies of `src/shared/sdk.ts`.
- Every subpath ships dual ESM + CJS with a correct `exports` entry (separate types per format).
  Modules import each other by relative path; `package.json` has no `imports` field.
- `src/cli` is the exception: it is ESM-only (excluded from `tsconfig.cjs.json`) and is not an
  `exports` subpath. `package.json` `bin` maps `pharn-node-diagnostics` to `dist/esm/cli/bin.js`, and
  `scripts/build.mjs` checks its shebang and makes it executable.
- `npm run check:exports` loads every subpath through `import` and `require` and runs
  `pharn-node-diagnostics --help`; `npm run check:package` checks the packed tarball's contents (including that
  each `bin` target ships executable) and that `engines.node` matches `.nvmrc`.
