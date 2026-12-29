# API reference

This page lists every supported export of `pharn-node-diagnostics`, one section per `exports` subpath.
Anything not listed on this page is internal: it can change or disappear in any release, including
a patch release. That covers files you could reach by a deep path such as
`pharn-node-diagnostics/dist/esm/agent/http-tracing.js` too.

`npm run check:exports` enforces the runtime lists below: it loads each subpath through `import` and
`require` and fails when the loaded names differ from the expected list, in either direction. The
type lists are not runtime exports and are checked by reading the declaration files.

## `pharn-node-diagnostics/agent`

Importing this subpath starts the agent (it reads `PHARN_NODE_DIAGNOSTICS_*` variables and `pharn-node-diagnostics.config.json`,
never a `.js` config, and writes NDJSON to the configured output), whichever of the functions below you import. The functions work next to the
running agent: the trace context, on-demand heap and allocation diagnostics, and the deopt parser.
To call them with the agent off, set `PHARN_NODE_DIAGNOSTICS_ENABLED=false` (or `PHARN_NODE_DIAGNOSTICS_OUTPUT=none`) before the
import: then nothing is patched and no config file is read. A worker thread never starts the agent.

**Runtime exports**

- `ANONYMOUS_FUNCTION` — the function name the deopt parser reports for an unnamed function
- `DEPENDENT_CODE_KIND` — the deopt event kind reported for dependent-code deoptimizations
- `PharnNodeDiagnosticsPermissionError` — what `takeHeapSnapshot` rejects with when the Node permission model
  denies the write
- `SPAN_RECORD_TYPE` — the `type` value of a span line in the NDJSON stream
- `captureError` — records an error your application handled as an `error` line with origin
  `handled` (see [Reporting handled errors](#reporting-handled-errors-captureerror) below)
- `createDeoptParser` — creates a parser for `--trace-deopt` output
- `currentTraceId` — returns the trace id of the current async context, if any. Next to an
  OpenTelemetry SDK it is the active OpenTelemetry span's trace id, even inside `runWithTrace`
- `runWithTrace` — runs a function inside a fresh trace context with a new trace id (it takes no id).
  While an OpenTelemetry span is active, that span's trace id is reported instead of the new one
- `sampleAllocations` — takes an allocation profile and returns the top allocation sites. Defaults:
  `samplingInterval` 32768 bytes (V8's own), `durationMs` 1000 ms, `limit` 20 sites
- `sampleHeapSpaces` — samples `v8.getHeapSpaceStatistics()`
- `takeHeapSnapshot` — writes a heap snapshot to disk on demand

**Types**

- `AgentLossCounters` — counters for samples and spans the agent dropped, and `errors`: handled
  errors over `captureError`'s rate cap (present once above 0)
- `AgentSample` — one combined sampler reading. The first sample after the process was stopped
  and resumed also carries `suspendedMs`, how long it was stopped in integer milliseconds, and
  its `eventLoop` figures are all 0 (see [`LIMITS.md`](./LIMITS.md) §9)
- `AgentSampleLine` — the NDJSON line shape for a sample: an `AgentSample` plus the writer's `pid`,
  `requests` (HTTP requests received since the agent started, cumulative, counted with tracing on or
  off; older agents write none) and `dropped`
- `AllocationSamplingOptions` — options for `sampleAllocations`
- `AllocationSite` — one allocation site in an allocation profile
- `BackpressureHotspot` — one stream with recorded backpressure stalls
- `BackpressureSample` — one backpressure reading
- `DeoptEvent` — one parsed deoptimization event
- `DeoptLocation` — a source location in a deoptimization event
- `DeoptParser` — the deopt output parser
- `DeoptParserOptions` — options for `createDeoptParser`
- `ErrorFrame` — one stack frame of an error line: `file`, `line`, `column` and, when named,
  `function`
- `ErrorOrigin` — how an error reached the agent: `uncaught`, `rejection` or `handled`
- `ErrorRecord` — an error as it appears in the NDJSON stream (`type: "error"`). `causes` holds the
  class names of the errors behind it, nearest first, at most 3: each is an error's `cause`, or the
  first of an `AggregateError`'s `errors`. It is absent without one, and never holds a message.
  `route` is the
  request's route template, present only when an integration recorded one (see
  [`pharn-node-diagnostics/express`](#pharn-node-diagnosticsexpress),
  [`pharn-node-diagnostics/fastify`](#pharn-node-diagnosticsfastify),
  [`pharn-node-diagnostics/hono`](#pharn-node-diagnosticshono),
  [`pharn-node-diagnostics/nestjs`](#pharn-node-diagnosticsnestjs) and
  [`pharn-node-diagnostics/nextjs`](#pharn-node-diagnosticsnextjs))
- `EventLoopSample` — one event loop delay reading
- `GcSample` — one garbage collection reading
- `HeaderRecord` — the NDJSON header line (`type: "header"`): the process's `pid`, its Node.js
  version (`nodeVersion`; absent from older agents) and, when a commit is set, `commit`, or
  `commitIgnored` for a value that is not one. Written once, before the process's first sample, span
  or handled error; an uncaught error can come before it. Without `commit` and `commitIgnored`, a
  process that ends before any of those lines writes none
- `HeapSnapshotOptions` — options for `takeHeapSnapshot`
- `HeapSnapshotResult` — the result of `takeHeapSnapshot`
- `HeapSpaceEntry` — one V8 heap space reading
- `HeapSpaceSample` — all heap spaces at one moment
- `MemorySample` — one memory reading
- `SpanRecord` — a trace span as it appears in the NDJSON stream: `TraceSpan` plus the writer's `pid`
  (absent on lines from older agents)
- `TraceSpan` — a finished HTTP request span. `route` is the request's route template, optional as on
  `ErrorRecord`; `path` is still the path as requested. `kind: 'client'` marks a request the app sent
  while it served another; a span without `kind` is a request it received. A client span's `durationNs`
  ends at the response headers, its `path` is `''` and `host` is absent unless `outboundTargets` is on
  (`host` has no port, and an IPv6 address no brackets),
  and `parentSpanId` is the `spanId` of the request being served. `spanId` is what a `traceparent`
  header sent with the request carries

### Reporting handled errors: `captureError`

Most errors in a server never crash it: a framework catches them and answers 500. The agent sees the
500 span and not the error behind it, because Node has no hook that reports a caught error. Pass it
on where your framework catches it:

```js
import { captureError } from 'pharn-node-diagnostics/agent';

captureError(error);
```

`captureError(error)` writes the same `error` line as an uncaught exception, with origin `handled`
and the `traceId` of the request in progress, so the collector and the dashboard tie the error to
that request's span. While an OpenTelemetry span is active, `traceId` is that span's trace id
(README "Next to an OpenTelemetry SDK"). It:

- accepts any value and never throws. A value that is not an `Error` is recorded by its type:
  `captureError('text')` has class `string`, `captureError(undefined)` class `undefined`, a plain
  object class `Object`. Only the value's constructor, `code`, `stack`, `cause`, `name`, `errors` and
  (with `errorMessages` on) `message` are read, and of at most 3 causes the constructor, `cause`,
  `name` and `errors`, so a circular object is fine.
- does nothing while the agent is not running: not imported, disabled (`PHARN_NODE_DIAGNOSTICS_ENABLED=false`,
  `PHARN_NODE_DIAGNOSTICS_OUTPUT=none`), in a worker thread, or in the first milliseconds after the import, before
  the agent has read its config and opened its output. Calling code needs no check.
- writes through the agent's bounded, drop-oldest output queue, the one sample lines use, and never
  waits on the output: the process is not exiting, so unlike an uncaught exception nothing is
  written synchronously.
- writes at most 10 handled error lines per second. Further calls in that second write nothing; they
  are counted, cumulatively, in `dropped.errors` on every later sample line (the field appears once
  it is above 0), and the dashboard shows the count next to the agent's other drops. A hot loop
  that calls it costs one counter increment per call past the cap.
- writes the same error object once per request, or once per `runWithTrace` call: a repeat there
  writes nothing and is not counted as dropped, so an error your code reports and then passes to an
  error middleware appears once. [`LIMITS.md`](./LIMITS.md) section 3 lists the repeats it cannot
  see.
- costs nothing until it is called: no request path is patched for it.
- works from either format: a `require()`d copy reaches the agent an `import` started.

The message is left out unless `errorMessages` is on, as for uncaught errors.

The Express, Fastify, Hono and NestJS integrations below report errors for you, except an error whose `statusCode` or
`status` is 400 to 499. Your own `captureError` call always reports.

**Express** — two middlewares from `pharn-node-diagnostics/express`, which also record the route
template:

```js
import 'pharn-node-diagnostics/agent'; // first, so the agent is running
import { errorMiddleware, requestMiddleware } from 'pharn-node-diagnostics/express';

app.use(requestMiddleware); // before your routes
// ... your routes
app.use(errorMiddleware); // after your routes
```

`errorMiddleware` is an error middleware, `(err, req, res, next)`, that reports the error as
`captureError` does and then calls `next(err)`, so Express's default handler still answers 500. See
[`pharn-node-diagnostics/express`](#pharn-node-diagnosticsexpress).
[`examples/express-app`](../examples/express-app/) calls it from a `node:http` app, whose
`GET /error` throws.

**Fastify** — one plugin from `pharn-node-diagnostics/fastify`, which also records the route template:

```js
import 'pharn-node-diagnostics/agent'; // first, so the agent is running
import { pharnNodeDiagnosticsPlugin } from 'pharn-node-diagnostics/fastify';

app.register(pharnNodeDiagnosticsPlugin); // before your hooks, routes and other plugins
```

It reports each error Fastify passes to `onError` hooks as `captureError` does, before your error
handler or Fastify's default one answers. See
[`pharn-node-diagnostics/fastify`](#pharn-node-diagnosticsfastify).
[`examples/fastify-app`](../examples/fastify-app/) is a Fastify app that uses it.

**Hono** on Node.js, with `@hono/node-server` — a handler for `app.onError` from
`pharn-node-diagnostics/hono`, which also records the route template of the request that failed:

```js
import 'pharn-node-diagnostics/agent'; // first, so the agent is running
import { errorHandler } from 'pharn-node-diagnostics/hono';
import { routePath } from 'hono/route';

app.onError(errorHandler(routePath)); // or errorHandler(routePath, yourHandler)
```

The response stays your handler's, or Hono's default one. See
[`pharn-node-diagnostics/hono`](#pharn-node-diagnosticshono).

**NestJS** — a wrapper for the exception filter that answers, from `pharn-node-diagnostics/nestjs`, which also
records the route template of the request that failed:

```js
import 'pharn-node-diagnostics/agent'; // first, so the agent is running
import { exceptionFilter } from 'pharn-node-diagnostics/nestjs';
import { BaseExceptionFilter } from '@nestjs/core';

// before your other global filters
app.useGlobalFilters(exceptionFilter(new BaseExceptionFilter(app.getHttpAdapter())));
```

The response stays that of the filter you wrap. Wrap your own filters too: Nest runs one filter per
exception. See [`pharn-node-diagnostics/nestjs`](#pharn-node-diagnosticsnestjs).

**Next.js** (15 and later) — `onRequestError` in `instrumentation.ts` at the project root, or in
`src/` when the app uses a `src/app` or `src/pages` layout. Next passes
the error it caught while rendering a Server Component, running a route handler or a Server
Action. The `NEXT_RUNTIME` check keeps the agent out of the Edge runtime, which has no Node core.
`reportNextError` records the error as `captureError` does, with the route template
(`/blog/[slug]`). Covered by [`examples/nextjs-app`](../examples/nextjs-app/):

```ts
import type { Instrumentation } from 'next';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('pharn-node-diagnostics/agent');
  }
}

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { reportNextError } = await import('pharn-node-diagnostics/nextjs');
    reportNextError(error, request, context);
  }
};
```

The template comes from `context.routePath` and goes on the error line and on the failed request's span,
as `route`. A request that does not fail gets none. Without `context` no route is recorded, as with
`captureError(error)`, which still works in this hook. See
[`pharn-node-diagnostics/nextjs`](#pharn-node-diagnosticsnextjs).

Next's documentation warns that the error may not be the original instance for a Server Component
render error. In the CORE-525 spike (`docs/reviews/SPIKE-SERVERLESS-NEXTJS-2026-11-29.md`) it was
the original object, with a `digest` added, for both a Server Component and a route handler error.
`reportNextError` never waits on I/O, so the hook does not slow the error response. On a serverless
function the agent's output is not read by anything, so this recipe is for a Next.js app that runs
as a long-lived server (`next start`, or `output: 'standalone'`).

The Express and Next.js examples do not import their framework. Each one is a `node:http` app whose
hook has the framework's exact signature and is called the way the framework calls it.

## `pharn-node-diagnostics/collector`

**Runtime exports**

- `DEFAULT_MAX_LINE_BYTES` — default longest NDJSON line the decoder accepts
- `DEFAULT_SPAN_CAPACITY` — default number of spans the collector keeps
- `createAlertEvaluator` — creates a transform that turns windows into alerts
- `createCollector` — creates the collector that aggregates samples into windows and keeps spans
- `createFileSink` — creates an alert sink that appends to a file
- `createNdjsonDecoder` — creates a transform that splits a byte stream into NDJSON records
- `createRingBuffer` — creates a fixed-size buffer that drops the oldest item when full
- `createStdoutSink` — creates an alert sink that writes to stdout
- `createWebhookSink` — creates an alert sink that posts to a URL
- `createWindowStore` — creates the file-backed window store behind `persist` (`path` and `maxBytes` required)
- `errorSignature` — an error's versioned signature from its class and top in-app frames; see "Error
  signature" below
- `groupErrors` — groups errors by signature, with count, first and last seen
- `validateAlertRules` — checks alert rules and returns them typed

**Types**

- `AggregatedWindow` — one aggregated time window. A window that received samples carrying
  `suspendedMs` has `suspended: { count, totalMs }` and leaves those samples out of `eventLoop`.
  `eventLoop.min`, `eventLoop.p50` and `gc.kinds` (`{ minor, major, incremental, weakcb }`) are
  optional: only a window restored from a file written by 0.4.x or earlier lacks them.
  [`LIMITS.md`](./LIMITS.md) section 3 says how each figure is taken from the samples.
  `deopts` is `{ count, dropped, functions: [{ name, count, reason }] }`, absent when there were
  none: `count` is every V8 bailout line received, `dropped` those credited to no function, and
  `functions` the top 5 by count, each with its latest `reason`. It needs a decoder with
  `deopts: true` and an app run with `node --trace-deopt`.
  `routes` is a `WindowRoutes`, absent when no span carried a route template.
- `Alert` — an alert the collector raised: a `ThresholdAlert` (no `kind` field), a
  `NewSinceCommitAlert` (`kind: 'new-since-commit'`; see "New since this commit" below) or a
  `RuleAlert` (`kind: 'rule'`; see "Window rules" below)
- `AlertComparison` — the comparison an alert rule applies
- `AlertMetric` — a metric an alert rule can watch
- `AlertRule` — an alert rule
- `AlertSink` — a destination for alerts
- `AlertState` — whether an alert is firing or resolved
- `ThresholdAlert` — an alert raised by an alert rule
- `NewSinceCommitAlert` — an error signature first seen on a new commit
- `Collector` — the collector
- `CollectorListener` — callbacks for collector events, given to `collector.subscribe()`:
  `window`, `alert`, `span`, and `error`, called once for every error line the collector keeps, from
  every process on the stream (with the commit that process named and, with `symbolizeErrorFrames`,
  its symbolized frames), before it goes into a window. A window lists only its first 10 errors; `error` sees all of them. `regression` is called
  after each window for which `collector.regression` holds a report, with that report. `requests` is
  called with a `CommitRequests` each time a process on the stream reports requests it served.
  `header` is called with the followed process's header line only, before its samples, spans and handled errors (an
  uncaught error can come first)
- `CommitComparison` — one measure of a `CommitRegressionReport`: `measure`, `verdict`, `previous`
  and `current`
- `CommitMeasure` — one commit's side of a comparison: `commit`, `value` (the median) and `windows`
- `CommitRegressionReport` — `collector.regression`: `{ advisory: true, comparisons, routes? }`; see
  "Commit comparison" below
- `CommitRequests` — requests one process served since its previous report, on the commit it named:
  `{ commit?, requests, dropped }`. With an older agent, which has no request counter, they are its
  spans, and `dropped` the spans it dropped; otherwise `dropped` is 0
- `CommitRouteReport` — the report's `routes`: `comparisons` (a `RouteComparison` each), and the
  counts `notEnoughData` and `dropped`
- `CollectorOptions` — options for `createCollector`
- `ErrorFrame` — one frame of an error line, with the symbolization fields (`inApp`, `path`,
  `unmapped`) a symbolizing collector sets
- `SymbolizeErrorFrames` — the `symbolizeErrorFrames` function: frames in, as many frames out
- `ErrorSymbolization` — the read-only `collector.symbolization` counters
- `ErrorGroup` — one group `groupErrors` returns
- `ErrorSignature` — what `errorSignature` returns: `signature`, `flags` and `unstable`
- `ErrorSignatureFlag` — a known weakness of a signature: `anonymous`, `unmapped`, `no-in-app-frames`
- `SignableError` — what `errorSignature` reads: `class` and `frames`
- `FileSinkOptions` — options for `createFileSink`
- `IgnoredReason` — why the collector ignored a record: `foreign` (not agent data), `malformed`
  (agent-shaped but unusable) or `other-process` (a sample or span of a process other than the one
  the windows follow; its request count, its errors and its header line are used)
- `IgnoredRecordHandler` — a callback for ignored records
- `NdjsonDecoder` — the NDJSON decoder
- `NdjsonDecoderOptions` — options for `createNdjsonDecoder`: `maxLineBytes`, `onSkipped`,
  `agentOnly`, and `deopts` (off by default), which also emits one object per V8 `--trace-deopt`
  bailout line. Only `collector.consume()` understands those objects; the line still counts in
  `invalid` and still reaches `onSkipped`. Load the decoder and the collector the same way, both
  with `import` or both with `require`: otherwise the collector does not recognise the objects and
  counts them in `collector.ignored` as `foreign`
- `NdjsonSkip` — a line the decoder skipped, with the reason
- `PersistOptions` — options for disk persistence of windows
- `RegressionMeasure` — a measure the commit comparison compares: `eventLoop.p99` or `heapAfterGc`
- `RegressionVerdict` — `regression`, `no-regression` or `not-enough-data`
- `RingBuffer` — the ring buffer
- `RouteComparison` — one route template of a `CommitRouteReport`: `route`, `verdict` (`regression` or
  `no-regression`), `previous` and `current`, in nanoseconds
- `RuleAlert` — an alert from the findings of one of the `rules`
- `RuleRunCounters` — the read-only `collector.rules` counters: `failed` runs and `skippedWindows`
- `SinkErrorHandler` — a callback for sink errors
- `SpanRecord` — a trace span record, re-exported from the agent
- `StdoutSinkOptions` — options for `createStdoutSink`
- `WebhookSinkOptions` — options for `createWebhookSink`
- `WindowDeopts` — a window's `deopts` field; see `AggregatedWindow` above
- `WindowError` — an error a window lists: an `ErrorRecord` without `type` and `pid`, plus its
  `signature` and, when unstable, `signatureFlags`
- `WindowErrors` — a window's `errors` field: how many error lines it received and the first 10
- `WindowPersistence` — the read-only `collector.persistence` view: file path, size, counters and
  `readBefore()`
- `WindowRoutes` — a window's `routes` field, request time by route template:
  `{ dropped, items: [{ route, count, medianNs }] }`, in the order the templates were first seen.
  `count` is every span of the template, `medianNs` the lower median duration of its first 256, and
  `dropped` the spans of templates past the first 64 (or longer than 256 characters)
- `WindowRule` — one of the collector's `rules`: `{ id, run }`
- `WindowRuleResult` — what `run` resolves to; a plugin runner's `RuleRunResult` fits it
- `WindowStore` — the window store

### Options

`createCollector(options)` takes:

- `windowMs` (required) — window length in ms, a positive integer.
- `capacity` (required) — how many windows, and separately how many alerts, the collector keeps in
  memory; the oldest is dropped when full. Once windows of two commits are kept, each closed window
  compares all of them, so the cost grows with `capacity` and with the number of route templates: a
  few ms at 300 windows, hundreds of ms at 86,400 with 20 templates.
- `spanCapacity` — how many spans it keeps (default `DEFAULT_SPAN_CAPACITY`, 1024).
- `alerts` — alert rules, checked when the collector is created (a bad rule throws, naming its id).
- `sinks` — where alerts go, besides `collector.alerts`: an array of ready sinks.
- `onSinkError(error, sink)` — called when a sink's `send()` rejects or its `close()` fails. A
  sink's own delivery failures go to the `onError` given to its factory. Without a handler the
  error becomes a process warning.
- `persist` — opt-in disk persistence of windows.
- `onIgnored` — called once for each record `consume()` skips.
- `symbolizeErrorFrames` — maps each error's frames to source positions; see "Error frames" below.
- `rules` — functions run over the recent closed windows; see "Window rules" below.
- `onRuleError(error, ruleId)` — called on a rule's first failure and when it is turned off. Without
  a handler the error becomes a process warning.

**Alert rules.** A rule is `{ id, metric, comparison, threshold, forWindows? }`:

- `id` — a non-empty string, unique among the rules.
- `metric` — one window field, by name:

  | Metric                                             | Unit        |
  | -------------------------------------------------- | ----------- |
  | `eventLoop.max`, `eventLoop.p99`, `eventLoop.p50`  | nanoseconds |
  | `eventLoop.min`, `eventLoop.mean`                  | nanoseconds |
  | `memory.heapUsedLast`, `memory.heapUsedMax`        | bytes       |
  | `memory.rssLast`, `memory.rssMax`                  | bytes       |
  | `gc.count`                                         | count       |
  | `gc.totalPause`, `gc.maxPause`                     | nanoseconds |
  | `gc.kinds.minor`, `gc.kinds.major`                 | count       |
  | `gc.kinds.incremental`, `gc.kinds.weakcb`          | count       |
  | `backpressure.events`                              | count       |
  | `backpressure.totalStall`, `backpressure.maxStall` | nanoseconds |

  A field the window lacks (see `AggregatedWindow`) reads as 0.

- `comparison` — `'>'` or `'>='`.
- `threshold` — a non-negative safe integer in the metric's unit: 50 ms is `50_000_000`, 512 MiB
  is `536_870_912`. No floats and no unit suffixes.
- `forWindows` — how many adjacent windows in a row must breach before the rule fires, an integer
  of at least 1 (default 1). Windows are adjacent when one starts where the previous one ended; a
  gap resets the count.

A rule is edge-triggered: it raises one `firing` alert when it starts breaching and one `resolved`
alert on the first window that does not breach, not one alert per window. Its state carries across
`consume()` calls. `pharn-node-diagnostics serve --alert '<metric><op><threshold>[:<windows>]'` builds the same
rule from the command line, with unit suffixes (see the README).

**New since this commit.** Besides the rules, the collector raises one alert when an error signature
(see "Error signature" below) is seen on a commit and was not seen on the previous commit, once the
new commit has served 100 requests (tracing may be off). The commit is that of the process the
collector follows; errors and requests of other processes count when they are on it too. It needs no rule and no option, and goes to `collector.alerts`, the `alert` listener
and every sink, the webhook included:

```json
{
  "kind": "new-since-commit",
  "state": "firing",
  "signature": "v1:3f2a…",
  "class": "TypeError",
  "commit": "fa1eade47b73733d6312d5abfad33ce9e4068081",
  "previousCommit": "0c2b9e4f00d1c8a7e6b5a4f3e2d1c0b9a8f7e6d5",
  "requests": 100,
  "memory": "persisted",
  "windowStart": 1700000020000,
  "windowEnd": 1700000021000
}
```

It carries no message and no path. `requests` is the commit's request count when it fired, and the
window is the one whose close raised it. It fires once per signature and commit, and never resolves.
The collector remembers the signatures of the current commit and the previous one, across
`consume()` calls. `memory` says how far back "not seen" reaches:

- `persisted` — the collector has `persist`, and after a restart it remembers the commits and
  signatures of the windows it restores (each window lists its first 10 errors);
- `since-start` — without `persist`, memory starts when the collector starts and a restart forgets.
  The first commit a collector sees has no previous commit, so it is the baseline and raises
  nothing; after a restart without `persist` the alert fires only once the collector has itself
  seen the commit change, and "not seen on the previous commit" means not seen since it started.

A followed process that writes no commit raises none, nor does a commit whose processes serve no HTTP.
`docs/LIMITS.md` says what one
collector cannot see.

**Window rules.** Each entry in `rules` is `{ id, run(windows) }`. When a window closes, the collector
calls each `run` in turn with the windows closed since it was created, oldest first: the newest 300,
or `capacity` if smaller. Restored windows are left out. `run` resolves to
`{ ok: true, findings: [{ windowStart, message }] }` or `{ ok: false, error: { code, message } }`,
which is what a plugin runner's `run()` gives:

```js
import { createCollector } from 'pharn-node-diagnostics/collector';
import { createPluginRunner, eventLoopLagRule } from 'pharn-node-diagnostics/plugin-runner';

const runner = createPluginRunner();
const { id, source } = eventLoopLagRule({ thresholdNs: 50_000_000, windows: 3 });
const collector = createCollector({
  windowMs: 1000,
  capacity: 300,
  rules: [{ id, run: (windows) => runner.run(source, windows) }],
});
// Later, in this order:
await collector.close();
await runner.close();
```

A rule raises one `firing` alert when a run reports a window that its previous run did not, and one
`resolved` alert (`count: 0`, no findings) on the first run that reports no new one:

```json
{
  "kind": "rule",
  "state": "firing",
  "ruleId": "pharn-node-diagnostics/event-loop-lag",
  "count": 3,
  "findings": [
    {
      "windowStart": 1700000001000,
      "message": "event-loop max 120000000 ns above 50000000 ns for 3 consecutive windows"
    }
  ],
  "windowStart": 1700000003000,
  "windowEnd": 1700000004000
}
```

`count` is how many new findings the run had; `findings` lists the last 10 of them (one is shown
here), with messages cut to 512 characters. `windowStart` and `windowEnd` are the newest window the
run saw.

Rules run beside the pipeline, one run at a time: aggregation never waits, and windows that close
during a run go to the next one. A `run` that rejects, gives `ok: false` or a malformed result has
failed: that is counted in `collector.rules.failed`, and after 3 failures in a row the rule is off
for the collector's life. A `run` must settle: `consume()` waits for the last runs, and `close()`
waits for the one in flight. [`LIMITS.md`](./LIMITS.md) section 3 has the limits.

**Sinks.** Each entry in `sinks` is a ready `AlertSink`: built with one of the factories below or
your own object with `send` and `close`. A configuration object such as `{ type: 'webhook', url }`
throws a `TypeError` naming the factory to use. Every factory takes an optional `name` for its error
messages and an optional `onError(error, sink)` for its delivery failures:

- `createStdoutSink({ stream? })` — one JSON line per alert to `stream` (default `process.stdout`).
- `createFileSink({ path })` — one JSON line per alert appended to `path` (created with mode
  `0600`).
- `createWebhookSink({ url, ... })` — a `POST` of each alert as JSON:
  - `url` — `http:` or `https:`. A URL with a username or password is refused: put credentials in
    `headers`.
  - `headers` — extra request headers. `content-type` is reserved (always `application/json`).
    Values never appear in logs or errors.
  - `timeoutMs` — per-request timeout (default 5000).
  - `retries` — extra attempts after a network error, a timeout or a 5xx (default 2). A 4xx or a
    redirect is not retried, and redirects are never followed.
  - `backoffMs` — wait before the first retry, doubled for each later one (default 100).
  - `maxInFlight` — most alerts being delivered at once (default 100). Alerts beyond that are
    dropped and reported.
  - `closeTimeoutMs` — how long `close()` waits for in-flight requests before it aborts them
    (default `timeoutMs`).

A bad option throws from the factory. Every alert goes to every sink, and a failing sink never
stops the others. A sink counts its losses in `failed` and `dropped`.

**Persistence.** `persist: { path, maxBytes, maxQueueSize? }` appends each closed window as one JSON
line to `path` (created with mode `0600`). `maxBytes` (required, a positive integer) caps the file.
When the next line would pass it, the file is rewritten with the newest windows that fit in half of
`maxBytes`. The first `consume()` restores the windows already in the file into `collector.windows`;
`await collector.restore()` does it earlier, for example before a dashboard starts serving.
`maxQueueSize` (default 1024) is how many windows may wait for the disk; when full, the oldest is
dropped and counted in `collector.persistence.dropped`. A disk failure never stops the collector:
it is counted in `collector.persistence.failed` and reported as a process warning.
`pharn-node-diagnostics serve --persist <file>` (or `PHARN_NODE_DIAGNOSTICS_PERSIST`) builds the same option with
`maxBytes` 16 MiB, so a CLI collector that restarts on each deploy keeps the previous commit's
windows. `collector.persistence.readBefore(before, limit, signal?)` resolves to the newest `limit`
windows in the file that hold samples (one of only errors is skipped) and whose `start` is below
`before` (epoch ms), in file order. Each call scans the file; it resolves to `[]` when there is no
file and rejects when the file cannot be read or `signal` aborts.

**Commit comparison.** `collector.regression` compares the running commit (the newest window's)
with the previous one (the newest earlier window that names another commit), over the windows the
collector keeps: `collector.windows`, which `persist` restores across a restart, and every run
`consume()` reads into the same collector. It is recomputed after each window and `undefined` until
a window names a commit and an earlier kept window names another. It is advisory, never an alert:
it goes to no sink. Each entry of `comparisons` names the `measure`, the two commits with their
`value` and how many `windows` it was taken over, and a `verdict`:

| Measure         | Value per window                                                       | Rise that counts |
| --------------- | ---------------------------------------------------------------------- | ---------------- |
| `eventLoop.p99` | `eventLoop.p99`, ns, over windows with a sample not taken after a stop | 25 % and 5 ms    |
| `heapAfterGc`   | `memory.heapUsedLast`, bytes, over windows in which a GC ran           | 25 % and 16 MiB  |

A commit's `value` is the lower median of its windows' values (an integer; `0` with no windows).
The verdict is `not-enough-data` while either commit has fewer than 20 windows for the measure, never
`no-regression`; with 20 or more each, it is `regression` when the running commit's median is at
least 25 % above the previous one (`current × 100 ≥ previous × 125`, in integers) and at least the
rise in the table above it, else `no-regression`.

`routes` compares request time per route template by the same rule, with a rise of 25 % and 5 ms. The
value per window is the template's `medianNs` in the window's `routes`, over the windows that list it.
`routes.comparisons` holds each template with 20 windows or more on both commits, regressions first,
then by route; `notEnoughData` is how many templates had fewer on either, and `dropped` how many
requests the windows of both commits left out because they already listed 64 templates. Only a span's
`route` is read, which an app with a framework integration records (`pharn-node-diagnostics/express`,
`pharn-node-diagnostics/fastify`; for failed requests only `pharn-node-diagnostics/hono`,
`pharn-node-diagnostics/nestjs` and, on Next.js, `reportNextError` when it runs before the span is
written), never its `path`,
which holds ids: requests without a template are not compared, and `routes` is absent when no window
of either commit saw one.

`pharn-node-diagnostics serve` reads one process, so it has a previous commit to compare with only with
`--persist <file>` (or `PHARN_NODE_DIAGNOSTICS_PERSIST`), which keeps the windows across a restart. A collector of
your own needs `persist` too, or must consume each run. What a regression can and cannot tell you is in
[`LIMITS.md`](./LIMITS.md) section 10.

**Error frames.** The agent writes each frame's built position (`file`, `line`, `column`,
`function`). Give the collector `symbolizeErrorFrames` and it maps every error's frames before the
error goes into a window. The usual function is `createErrorFrameSymbolizer` from
`pharn-node-diagnostics/analyzer`, which reads source maps on a Worker Thread, so the collector imports
nothing from the analyzer and your code chooses whether to load it:

```js
import { createErrorFrameSymbolizer } from 'pharn-node-diagnostics/analyzer';
import { createCollector } from 'pharn-node-diagnostics/collector';

const symbolizer = createErrorFrameSymbolizer({ repoRoot: '/srv/app' });
const collector = createCollector({
  windowMs: 1000,
  capacity: 300,
  symbolizeErrorFrames: symbolizer.symbolize,
});
// ... consume(), and at shutdown:
await collector.close();
await symbolizer.close();
```

Each frame then carries:

- `inApp` — `true` when its file lies inside the repository root and under no `node_modules`
  directory; `false` for a dependency, a file outside the root, or Node's own code.
- `path` — the file relative to the root, `/`-separated, only on an in-app frame. A frame that is
  not in-app never has one, so an exporter sends `path`, never `file`.
- `unmapped: true` — no source map mapped the frame: `file`, `line` and `column` are the built
  position, kept as the agent wrote it, and a receiver must not match the line against the source.
  Otherwise `file`, `line` and `column` are the source position.

A source map whose source resolves outside the root is refused (the frame is `unmapped`), and a
malformed map costs only the frames of its own file. The work runs off the stream pipeline: a slow
symbolizer never holds back samples or windows, and an error lands in the window open when its
frames come back. An error the symbolizer fails on (it rejects, throws or returns frames of the
wrong shape) is kept with the agent's frames, counted in `collector.symbolization.failed`, and the
first failure of a run is a process warning; past 32 errors in flight in one `consume()`, an error
passes on as written, counted in `skipped`. `collector.symbolization` is `undefined` without
`symbolizeErrorFrames`. What a match needs is in [`LIMITS.md`](./LIMITS.md) section 3.

**Error frames on a serverless function.** A function has no pipe into a collector and no place for
a worker pool. `mapErrorFramesInProcess(frames, { repoRoot? })` from `pharn-node-diagnostics/analyzer`
maps the frames in the calling process instead, through the map each built file names, and returns
them as `createErrorFrameSymbolizer` does (`inApp`, `path`, `unmapped`, never a guessed line).
`repoRoot` defaults to the working directory, which is the app's directory on a Vercel function and
under Next.js's standalone `server.js`. Decoded maps are kept between calls in a bounded in-process
cache (128 maps, about 32 MiB of heap, least recently used out first, keyed by root, `maxFileBytes`
and built file; a built file whose size or modification time changed is read again), so a chunk's
map is parsed once, not once per error. For Next.js, the chunk maps must first reach the function:
Next writes a `.map` next to every server chunk, but its file traces leave them out, so add them
with `addNextServerSourceMapsToTraces` in `next.config` (it also strips each map's
`sourcesContent`):

```ts
// next.config.ts
import type { NextConfig } from 'next';
import { addNextServerSourceMapsToTraces } from 'pharn-node-diagnostics/analyzer';

const nextConfig: NextConfig = {
  compiler: {
    runAfterProductionCompile: async ({ distDir }) => {
      await addNextServerSourceMapsToTraces(distDir);
    },
  },
};

export default nextConfig;
```

Then, where the error is reported (Next's `onRequestError`):

```ts
import { mapErrorFramesInProcess } from 'pharn-node-diagnostics/analyzer';

// frames: [{ file, line, column, function? }, ...] parsed from error.stack, innermost first
const mapped = await mapErrorFramesInProcess(frames);
// [{ path: 'lib/thrower.ts', line: 10, column: 21, inApp: true, ... }, ...]
```

Checked on a Vercel preview deployment and under `output: 'standalone'`; what it needs and costs
is in [`LIMITS.md`](./LIMITS.md) section 8.

**Error signature.** Every error a window lists carries `signature`, an identity for the same bug
that an edit above its frames does not change, computed when the error goes into the window (after
symbolization, when `symbolizeErrorFrames` is set) and again when a window is read back from disk.
`errorSignature({ class, frames })` returns `{ signature, flags, unstable }`; a window error keeps
`signature` and, only when `flags` is not empty, `signatureFlags`. Version 1, exactly, so a receiver
(such as pharn-app) can recompute it:

1. Take the frames innermost first, as the error lists them. The **in-app frames** are those with
   `inApp: true` and a `path`. Take the first 3 of them; for each, the file is its `path`
   (repository-relative, `/`-separated) and the name is its `function`, or `""` when it has none.
2. **Fallback**, only when no frame is in-app (the collector had no repository root, or every frame
   is outside the app): take the first 3 frames that do not have `inApp: false`, whose `file` does
   not start with `node:` and contains no `/node_modules/` or `\node_modules\` segment. For each, the
   file is the part of `file` after its last `/` or `\` (its basename) and the name is its
   `function`, or `""`. Zero frames is allowed: the signature is then the class alone.
3. The input is the error's `class`, then each chosen frame's file and name in order, joined by the
   character U+0000 (`class␀file1␀name1␀file2␀name2…`), encoded as UTF-8.
4. The signature is `v1:` followed by the input's SHA-256 digest in lowercase hex (64 digits).

Nothing else is read: no line, no column, no message, and no `code` (a code often varies with
conditions rather than the code path, so two errors of one throw site stay one group). `flags`
holds, in this order and each at most once: `anonymous` when a chosen frame has no function name,
`unmapped` when a chosen frame is `unmapped: true`, and `no-in-app-frames` when the fallback was used.
`unstable` is `true` exactly when `flags` is not empty.

A renamed or moved function changes the signature by design; when two bugs merge and one bug splits
is in [`LIMITS.md`](./LIMITS.md) section 3. A later rule gets a new prefix (`v2:`), so old and new
groups never mix.

`groupErrors(errors)` takes errors with `class`, `frames` and `timestamp` (window errors or error
records) and returns one `ErrorGroup` per signature, in the order each first appears:
`{ signature, class, count, firstSeen, lastSeen, signatureFlags, unstable }`, with `firstSeen` and
`lastSeen` the earliest and latest `timestamp`. A window lists only its first 10 errors, so grouping
`window.errors.items` counts those 10, not `window.errors.count`; to count every error, subscribe a
listener with an `error` callback, as the pharn.dev exporter does.

Example, from `src/collector/collector-alert-sinks.ac3.integration.test.ts` (here `stream` is any
`Writable` and `server.url` a local HTTP endpoint):

```js
import {
  createCollector,
  createStdoutSink,
  createWebhookSink,
} from 'pharn-node-diagnostics/collector';

const rules = [{ id: 'loop-max', metric: 'eventLoop.max', comparison: '>', threshold: 100 }];

const collector = createCollector({
  windowMs: 1000,
  capacity: 10,
  alerts: rules,
  sinks: [
    createStdoutSink({ stream }),
    createWebhookSink({
      url: server.url,
      retries: 0,
      timeoutMs: 2000,
      onError: (error) => {
        sinkErrors.push(error);
      },
    }),
  ],
});
```

The threshold `100` there is 100 nanoseconds, a test value. To persist windows too, add for example
`persist: { path, maxBytes: 1_000_000 }` (from `src/collector/collector-bounds.integration.test.ts`).

## `pharn-node-diagnostics/analyzer`

**Runtime exports**

- `DEFAULT_MAX_ERROR_MAP_BYTES` — default largest built file or source map the error frame
  symbolizer reads (32 MiB)
- `DEFAULT_MAX_IN_PROCESS_MAP_BYTES` — default largest built file or source map
  `mapErrorFramesInProcess` reads (8 MiB)
- `DEFAULT_MAX_SNAPSHOT_BYTES` — default largest heap snapshot the analyzer reads
- `DEFAULT_MAX_SOURCE_FILE_BYTES` — default largest source or source map file the symbolizer reads
- `DEFAULT_RESOURCE_LIMITS` — default memory limits for worker threads
- `HeapSnapshotTooLargeError` — thrown when a heap snapshot exceeds the size limit
- `MalformedSourceMapError` — thrown when a source map cannot be parsed
- `WorkerCrashedError` — a worker thread exited while running a task
- `WorkerPoolClosedError` — a task was submitted to a closed pool
- `WorkerQueueFullError` — the pool queue is full
- `WorkerTaskError` — a task threw inside the worker
- `WorkerTaskTimeoutError` — a task ran longer than its timeout
- `addNextServerSourceMapsToTraces(distDir)` — a Next.js build step for `compiler.runAfterProductionCompile`:
  adds each traced server chunk's `.map` to its file trace (`<distDir>/server/**/*.nft.json`), so
  `output: 'standalone'` and a Vercel function ship them, and strips their `sourcesContent`; resolves
  to `{ traces, maps }`, rejects (failing the build) on a missing server directory or a trace that is
  not JSON
- `createErrorFrameSymbolizer({ repoRoot, pool?, maxFileBytes?, timeoutMs? })` — maps error frames
  to source positions relative to `repoRoot`, on the symbolization worker with reads confined to
  `repoRoot`; its `symbolize` is the collector's `symbolizeErrorFrames` (see the collector's "Error
  frames"), and `close()` closes the pool it created
- `createHeapSnapshotPool` — creates a worker pool for heap snapshot work
- `createSymbolizationPool` — creates a worker pool for stack-trace symbolization
- `createWorkerPool` — creates a general worker thread pool
- `diffHeapSnapshots` — compares two heap snapshot files by path: per-type count and self-size
  changes, unchanged types left out, growth and shrink ranked together by absolute size change
- `heapSnapshotTimeoutMs` — the default heap snapshot analysis timeout for a file of a given size
- `mapErrorFramesInProcess(frames, { repoRoot?, maxFileBytes? })` — maps error frames in the calling
  process through the map next to each built file (no worker pool), for a serverless function; the
  same result as `createErrorFrameSymbolizer`'s `symbolize`, with reads confined to `repoRoot`
  (default the working directory)
- `summarizeHeapSnapshot` — summarizes a heap snapshot file by constructor type
- `symbolizeStackFrames` — maps stack frames back to original source positions

**Types**

- `ErrorFrameSymbolizer` — what `createErrorFrameSymbolizer` returns: `symbolize` and `close`
- `ErrorFrameSymbolizerOptions` — options for `createErrorFrameSymbolizer`
- `HeapSnapshotDiff` — the difference between two heap snapshots
- `HeapSnapshotDiffEntry` — one row of a snapshot diff
- `HeapSnapshotSummary` — a snapshot summary
- `HeapSnapshotTypeStats` — counts and sizes for one type in a summary
- `InProcessFrameMapOptions` — options for `mapErrorFramesInProcess`
- `NextServerSourceMapsResult` — what `addNextServerSourceMapsToTraces` resolves to
- `OriginalPosition` — a position in the original source
- `StackFrame` — a stack frame to symbolize
- `SymbolizedFrame` — a stack frame with its original position
- `WorkerPool` — the worker pool
- `WorkerPoolOptions` — options for `createWorkerPool`

## `pharn-node-diagnostics/dashboard`

**Runtime exports**

- `createDashboardServer` — creates the HTTP server that serves the dashboard and its SSE stream
- `isLoopbackHost` — true for `localhost`, `::1` and `127.0.0.0/8`

**Types**

- `DashboardServer` — the dashboard server
- `DashboardServerOptions` — options for `createDashboardServer`

The event stream (`/events`) carries `window`, `alert` and `span` events, and a `regression` event
with each `collector.regression` report (the latest one first in a new client's replay, after the
alerts). The page lists it under "Since the last commit change", routes included, and draws a dashed
line on every sparkline at the window where the commit changes.

The optional `pharn` option takes the pharn.dev link's status, an object with a `noInAppFrames`
number such as a `PharnExporter` (`pharn-node-diagnostics serve` passes its own). While that number is above 0, the
stream carries a `pharn` event, `{ "noInAppFrames": n }`, in a new client's replay and with each
heartbeat, and the page's header shows it. Without the option, or at 0, there is no such event.

`GET /windows?before=<ms>` answers `{ "windows": [...] }`: up to 300 persisted windows that hold
samples, the newest ones whose `start` is below `before` (epoch ms, digits only), in file order and
without their `errors` and `routes`. It exists only when the collector has `persist` (otherwise
`404`) and passes the same `Host`, cross-origin and token checks as `/events`. A bad `before` gets
`400`. A request while another read runs, or while 4 answers are unfinished, gets `503`. A file that
cannot be read gets `500`, and the first of a run of failures goes to `onError`. A client that
leaves stops its read.

A request to `/events` or `/windows` that a browser marks as cross-origin (a foreign `Origin`, or a
`Sec-Fetch-Site` other than `same-origin` or `none`) gets `403`.

## `pharn-node-diagnostics/plugin-runner`

**Runtime exports**

- `BuiltinRuleId` — the ids of the built-in rules
- `RuleErrorCode` — the error codes a rule run can report
- `RuleParameterError` — thrown for an invalid rule parameter
- `createPluginRunner` — creates the sandboxed rule runner
- `eventLoopLagRule` — the built-in event loop lag rule
- `gcPauseShareRule` — the built-in GC pause share rule
- `heapGrowthRule` — the built-in heap growth rule
- `loadRulesDirectory` — loads rule files from a directory
- `runRules` — runs a set of rules over aggregated windows

**Types**

- `EventLoopLagParams` — parameters of the event loop lag rule
- `GcPauseShareParams` — parameters of the GC pause share rule
- `HeapGrowthParams` — parameters of the heap growth rule
- `PluginRunner` — the rule runner
- `PluginRunnerOptions` — options for `createPluginRunner`
- `RuleDescriptor` — the description of a rule
- `RuleErrorCodeValue` — one value of `RuleErrorCode`
- `RuleFinding` — a finding a rule produced
- `RuleLoadFailure` — a rule file that failed to load
- `RuleResults` — the results of `runRules`
- `RuleRunResult` — the result of one rule
- `RulesDirectoryResult` — the result of `loadRulesDirectory`

### Writing a rule

The plugin runner needs `isolated-vm` 6.x, an optional peer dependency: `npm install isolated-vm`.
Without it every run fails with `PHARN_NODE_DIAGNOSTICS_ISOLATED_VM_MISSING`.

A rule is the **body of a function** that receives `windows`, an array of collector windows
(`AggregatedWindow`, in the order you pass them). It returns an array of findings,
`[{ windowStart, message }]`, where `windowStart` is the `start` of the window the finding is about
(an integer) and `message` is a string. An empty array means nothing was found.

- The body runs synchronously in strict mode, in a fresh `isolated-vm` isolate inside a child
  process. It sees a JSON copy of the windows and plain JavaScript only: no `require`, no
  `process`, no Node APIs. A returned promise is not awaited.
- The first runs get few windows. A rule that looks back N windows must check `windows.length`
  first: if it throws, the collector turns it off after 3 failures in a row.
- Window values use the units of the alert metrics above: nanoseconds for lag, pauses and stalls,
  bytes for memory, all integers.
- `runner.run()` **returns the findings to its caller**: it resolves to `{ ok: true, findings }` or
  `{ ok: false, error: { code, message } }`, and never rejects. To raise findings as alerts, give the
  rule to the collector (see "Window rules" above) or use `pharn-node-diagnostics serve --rules <file>`.

Limits for one run, set through `createPluginRunner(options)`:

| Option           | Default | Exceeding it fails with                                          |
| ---------------- | ------- | ---------------------------------------------------------------- |
| `timeoutMs`      | 1000    | `PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT`                            |
| `memoryLimitMb`  | 64      | `PHARN_NODE_DIAGNOSTICS_RULE_MEMORY_LIMIT` (the minimum is 8)    |
| `maxFindings`    | 10 000  | `PHARN_NODE_DIAGNOSTICS_RULE_INVALID_RESULT`                     |
| `maxResultBytes` | 1 MiB   | `PHARN_NODE_DIAGNOSTICS_RULE_INVALID_RESULT` (the result's JSON) |

A rule that throws fails with `PHARN_NODE_DIAGNOSTICS_RULE_THREW`, one that does not compile with
`PHARN_NODE_DIAGNOSTICS_RULE_COMPILE_ERROR`, and a result that is not an array of `{ windowStart, message }` with
`PHARN_NODE_DIAGNOSTICS_RULE_INVALID_RESULT`. The runner does not disable a failing rule; the collector's `rules` do, after 3 failures
in a row.

**Rule files.** `loadRulesDirectory(dir)` reads every `.js` file directly inside `dir`
(subdirectories are not read) as rule text, sorted by name. The rule's id is the file name without
`.js`. The host process never imports or evaluates the text; only the sandbox runs it. A file over
1 MiB is not read and is reported in `failures` with `PHARN_NODE_DIAGNOSTICS_RULE_FILE_UNREADABLE`; so is a file
that cannot be read. A directory that cannot be listed gives
`{ ok: false, error: { code: 'PHARN_NODE_DIAGNOSTICS_RULES_DIR_UNREADABLE' } }`.
`runRules(runner, rules, windows)` runs the loaded rules (and the built-ins, if you add them) one
after another and returns one result per rule id. A duplicate id fails every copy with
`PHARN_NODE_DIAGNOSTICS_RULE_DUPLICATE_ID`. You create and close the runner.

Example, from `src/plugin-runner/plugin-runner-sandbox.ac1.integration.test.ts`. Saved as a `.js`
file, `RULE_SOURCE` is also a rule file `loadRulesDirectory` can load:

```js
import { createPluginRunner } from 'pharn-node-diagnostics/plugin-runner';

const RULE_SOURCE = `
const findings = [];
for (const w of windows) {
  if (w.eventLoop.max > 100) {
    findings.push({ windowStart: w.start, message: 'event-loop max ' + w.eventLoop.max });
  }
}
return findings;
`;

const runner = createPluginRunner();
const windows = [windowAt(1_000, 50), windowAt(2_000, 500), windowAt(3_000, 50)];
const result = await runner.run(RULE_SOURCE, windows);
// result: { ok: true, findings: [{ windowStart: 2000, message: 'event-loop max 500' }] }
await runner.close();
```

`windowAt(start, eventLoopMax)` is the test's helper that builds a full window.

### Bundled rules

`eventLoopLagRule`, `heapGrowthRule` and `gcPauseShareRule` take these parameters, and so does a
`.json` file for `pharn-node-diagnostics serve --rules`. All are integers and optional:

| Rule                                    | Parameter           | Meaning                                                    | Default   | Allowed   |
| --------------------------------------- | ------------------- | ---------------------------------------------------------- | --------- | --------- |
| `pharn-node-diagnostics/event-loop-lag` | `thresholdNs`       | the event-loop max is above it, in nanoseconds             | 100000000 | 0 or more |
|                                         | `windows`           | for at least this many adjacent windows                    | 3         | 1 or more |
| `pharn-node-diagnostics/heap-growth`    | `windows`           | heap used rises across at least this many adjacent windows | 3         | 2 or more |
| `pharn-node-diagnostics/gc-pause-share` | `thresholdPerMille` | GC pauses take more than this many thousandths of a window | 100       | 0 to 1000 |

Windows are adjacent when each starts where the last one ended. A gap (as for an alert rule) or a
window without samples starts the count again.

With `--rules`, each bundled rule can be set up once: the same id in two files exits with code 2,
and of a key repeated in one `.json` file only the last counts.

## `pharn-node-diagnostics/otel`

**Runtime exports**

- `AGGREGATION_TEMPORALITY_DELTA` — the OTLP delta aggregation temporality value
- `SPAN_KIND_CLIENT` — the OTLP client span kind value: a request the app sent
- `SPAN_KIND_SERVER` — the OTLP server span kind value: a request the app received
- `STATUS_CODE_ERROR` — the OTLP error status code value
- `STATUS_CODE_UNSET` — the OTLP unset status code value
- `createOtlpMetricsExporter` — creates an OTLP/HTTP JSON exporter for collector windows
- `createOtlpTraceExporter` — creates an OTLP/HTTP JSON exporter for spans
- `toOtlpMetrics` — converts windows to an OTLP metrics request body
- `toOtlpTraces` — converts spans to an OTLP traces request body

**Profile** (`OtlpExporterOptions`, and the `toOtlpMetrics` and `toOtlpTraces` options)

- `profile` — `'default'`, or `'metadata'`: no `url.path`, `server.address`, `host.name` or `process.pid`, and a span
  named by its method, plus its route template (also sent as `http.route`) when it has one that does
  not look private (an email address, a query, a UUID, a long number, a random token). A method that is
  not an HTTP method is sent as `_OTHER`, in a span named `HTTP`, and a `commit` that is not 7 to 40
  hexadecimal characters is left out. A `serviceInstanceId` that is not a UUID of version 4, 5, 7 or 8
  is sent as a version 8 UUID made from its SHA-256 (versions 1 and 6 can hold the machine's MAC
  address). The README lists [what each profile sends](../README.md#what-each-profile-sends). Any
  other `profile` throws a TypeError.

Both exporters use `'metadata'` whatever `profile` says for an endpoint on `pharn.dev` or a subdomain,
and for any endpoint once the process has a pharn.dev key: `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` or
`PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY` set (not empty), or a key passed to `createPharnExporter`,
`createPharnContentExporter`, `createPharnSender`, `reportNextError`, `reportError` or `wrapHandler` (the last three from the first
request they start). They look for a key when they are created and again for each batch, and a key once seen counts until the process ends. A key passed in code counts in the thread it was passed in: an exporter in another worker thread needs `profile: 'metadata'`.
`toOtlpMetrics` and `toOtlpTraces` do not look for one: if you send their result to pharn.dev yourself,
pass `profile: 'metadata'`.

**With `pharn-node-diagnostics serve`.** `--otlp-endpoint <url>`, or `OTEL_EXPORTER_OTLP_ENDPOINT` when the flag is not
given, creates both exporters for `<url>` plus `v1/metrics` and `v1/traces`, with the headers of
`OTEL_EXPORTER_OTLP_HEADERS`, also when the address comes from the flag. `--otlp-observatory`, or
`PHARN_NODE_DIAGNOSTICS_OBSERVATORY` set to `1` or `true`, creates them for `https://pharn.dev/api/v1/otlp`, with
`PHARN_NODE_DIAGNOSTICS_PHARN_KEY` as the bearer token and the `metadata` profile. That address is provisional until
pharn.dev's intake exists; `PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL` replaces it (`https:`, or `http:` to a loopback
host). There is one destination: `--otlp-endpoint` with either form of the opt-in exits 2. The opt-in
wins over `OTEL_EXPORTER_OTLP_ENDPOINT`: that address and `OTEL_EXPORTER_OTLP_HEADERS` are then ignored,
with a warning. An empty variable counts as unset. A bad setting, or the opt-in without a key, exits 2;
the message never quotes a value.
`OTEL_EXPORTER_OTLP_COMPRESSION` works as below. The service name comes from `OTEL_SERVICE_NAME` or `OTEL_RESOURCE_ATTRIBUTES` in the
environment of `pharn-node-diagnostics serve`, as for any exporter created without `serviceName`. Not read: the endpoint, headers and compression
variables for one signal, `OTEL_EXPORTER_OTLP_PROTOCOL` and `OTEL_EXPORTER_OTLP_TIMEOUT`. The `counts:`
line gets `otlp.sent` and `otlp.dropped` ([units](./LIMITS.md#2-in-process-so-shared-fate)).

**Compression and headers** (`OtlpExporterOptions`)

- `compression` — `'gzip'` or `'none'`; any other value throws a TypeError. With `'gzip'` each batch is
  compressed once, off the event loop, and sent with `content-encoding: gzip`; a retry sends the same
  bytes. Without the option, `OTEL_EXPORTER_OTLP_COMPRESSION` (`gzip` or `none`, in any case) decides
  for both exporters. When it is unset or empty, the default is `'gzip'` for an endpoint on `pharn.dev`
  or a subdomain and `'none'` for any other, with or without a pharn.dev key. Another value gives a
  process warning when an exporter is created and is ignored. The variables for one signal
  (`OTEL_EXPORTER_OTLP_TRACES_COMPRESSION`, `OTEL_EXPORTER_OTLP_METRICS_COMPRESSION`) are not read:
  use the option of that exporter. A batch that cannot be compressed, or not within `timeoutMs`,
  counts as failed and is not retried.
- `headers` — extra request headers. `content-type` and `content-encoding` are reserved: giving one
  throws a TypeError. Each request carries `user-agent: pharn-node-diagnostics/<version> node/<version>`; a
  `user-agent` of your own replaces it.

**Service name and version**

An exporter reads both once, when it is created. `service.name` is the `serviceName` option, else
`OTEL_SERVICE_NAME`, else `service.name` in `OTEL_RESOURCE_ATTRIBUTES`, else `pharn-node-diagnostics`.
`service.version` is the one in `OTEL_RESOURCE_ATTRIBUTES`, and is left out when there is none. A list
with a pair that is not `key=value`, a bad percent escape, or a key or value over 255 characters is
ignored whole, with one process warning per exporter that does not quote it.

When you upgrade from 0.6.0 or earlier, a process that already sets `OTEL_SERVICE_NAME` (or
`service.name` in the list) sees its Pharn Node Diagnostics series and traces move from the service `pharn-node-diagnostics` to
that name: change the dashboards and alerts that filter on `service.name=pharn-node-diagnostics`, or pass
`serviceName: 'pharn-node-diagnostics'` to keep the old name.

`toOtlpMetrics` and `toOtlpTraces` read no environment variable: pass `serviceName` (default `pharn-node-diagnostics`)
and `serviceVersion` (default none). The `metadata` profile leaves out a version that looks like a
random token and is not a commit, and sends the name as set.

**Retry options** (`OtlpExporterOptions`)

- `retries` — extra attempts after a 429, 502, 503 or 504, a network error or a timeout (default
  2). No other status is retried, and a redirect never is. `0` sends each batch once. A retry can
  deliver a batch twice.
- `backoffMs` — wait before the first retry, doubled for each later one, with jitter (default
  1000). A `Retry-After` header replaces it; one longer than `timeoutMs` fails the batch at once.

Each exporter also has `partialBatches` and `rejectedItems`: batches a 2xx answer accepted with a
populated `partialSuccess` (never retried, reported once), and the spans or data points the
endpoint rejected in them.

**Types**

- `OtlpExporterOptions` — options shared by both exporters
- `OtlpMetric` — one OTLP metric
- `OtlpMetricsExporter` — the metrics exporter
- `OtlpMetricsExporterOptions` — options for `createOtlpMetricsExporter`
- `OtlpMetricsRequest` — an OTLP metrics request body
- `OtlpNumberDataPoint` — one OTLP number data point
- `OtlpProfile` — what a request carries: `'default'` or `'metadata'`
- `OtlpSpan` — one OTLP span
- `OtlpTraceExporter` — the trace exporter
- `OtlpTraceExporterOptions` — options for `createOtlpTraceExporter`
- `OtlpTracesRequest` — an OTLP traces request body

## `pharn-node-diagnostics/pharn`

The optional link to pharn.dev: it sends error groups to your pharn.dev workspace, and nothing is
sent unless you create it with a key. The rules (off by default, what may and may not be sent) are
[`decisions/0001-PHARN-DEV-LINK.md`](./decisions/0001-PHARN-DEV-LINK.md); the body is
[`schema/production-errors.v1.json`](./schema/production-errors.v1.json) or, with schema version 2,
[`schema/production-errors.v2.json`](./schema/production-errors.v2.json). This entry point is
separate from the agent's: `pharn-node-diagnostics/agent` holds no code that opens a connection (a test
reads the built agent files to prove it). A key passed to `createPharnExporter`, `createPharnContentExporter`, `createPharnSender`,
`reportNextError`, `reportError` or `wrapHandler` also makes every OTLP exporter in the process use its
[`metadata` profile](#pharn-node-diagnosticsotel).

**Runtime exports**

- `DEFAULT_PHARN_URL` — `https://pharn.dev/api/v1/errors`, the intake used when no `url` is given
- `buildPharnPayload` — builds the version 1 request body for error groups, from an allow-list of fields
- `countRequest` — counts one request a serverless function instance serves, so its commit has an
  error rate; sent with the next error, or on its own at most once a minute
- `createPharnContentExporter` — creates the collector listener that sends redacted error messages,
  apart from the error groups
- `createPharnExporter` — creates the collector listener that sends each interval's error groups
- `createPharnSender` — creates a sender that POSTs one body, for use inside the app's own process
- `reportError` — reports one error from any serverless function (AWS Lambda first); its promise
  resolves once the request has ended, or at once inside a handler in `wrapHandler`, which then waits
- `reportNextError` — reports one error from Next.js `onRequestError` in the app's own process (a
  serverless function): starts one request, handed to `waitUntil`; its repeats within a second go in
  one more, with their count
- `wrapHandler` — wraps an async serverless handler: counts each invocation, reports the error it
  throws, and waits for the request before it returns

**Types**

- `ErrorReporterOptions` — options for `reportError` and `wrapHandler`
- `PharnError` — what a group sends from an error: `class`, `code`, `origin`, `frames`, `commit`
- `PharnContentExporter` — the message exporter: `listener`, `origin`, `sent`, `dropped`, `flush()`,
  `close()`
- `PharnContentExporterOptions` — options for `createPharnContentExporter`
- `PharnExporter` — the exporter: `listener`, `origin`, `sent`, `dropped`, `noInAppFrames`,
  `flush()`, `close()`
- `PharnExporterOptions` — options for `createPharnExporter`
- `NextErrorReporterOptions` — options for `reportNextError`, the same as `ErrorReporterOptions`
- `PharnGroupInput` — one group for `buildPharnPayload`: `{ error, count, firstSeen, lastSeen }`
- `PharnPayload` — the version 1 body: `{ schemaVersion: 1, runtime, groups, traffic? }`
- `PharnPayloadV2` — the version 2 body: `{ schemaVersion: 2, batchId, sdk, runtime, groups, traffic? }`
- `PharnPayloadFrame` — one frame as sent
- `PharnPayloadGroup` — one group as sent
- `PharnPayloadTraffic` — one commit's requests as sent: `{ commit?, requests, dropped, lowerBound? }`
- `PharnTrafficInput` — one commit's requests for `buildPharnPayload`: `{ commit?, requests, dropped }`
- `PharnSendResult` — how one request ended; `retryAfterMs` is a 429's `retry-after`, when it sent a
  usable one
- `PharnSender` — the sender: `origin` and `send(payload, signal?)`
- `PharnSenderOptions` — options for `createPharnSender`

**With `pharn-node-diagnostics serve`.** Set `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` (a non-empty key turns the link on) and, for a
test intake, `PHARN_NODE_DIAGNOSTICS_PHARN_URL`. `PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION` picks the version of the body: `1`,
the default, or `2`. All three are read from the environment only, never a flag, so the key does not
show in the process list. Only `pharn-node-diagnostics serve` needs the key. The agent ignores all three, but
`reportNextError`, `reportError`, `wrapHandler` and `countRequest` send from the app's own process when the key
is set there, and an error or request that `pharn-node-diagnostics serve` also reads from the agent's output is then counted
twice. For an app that calls one of them, set the key for `pharn-node-diagnostics serve` only. The observatory entry reads the
same variables in the app's own process. With a key, `pharn-node-diagnostics serve` prints the intake's
origin once, adds `pharn.dropped` to its `counts:` line, reports the first failure of a streak on
stderr, and sends what is left when it shuts down. Without `--repo-root` (or `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`) it
prints one warning at start, because no frame can then be sent with a file or line. The key alone starts
no OTLP export; `--otlp-observatory` does ([above](#pharn-node-diagnosticsotel)). A bad key, address or schema version exits 2 before any input is
read; the message names the variable, never its value.

**`createPharnExporter(options)`** returns a `PharnExporter`; subscribe its `listener` to a
collector (`collector.subscribe(exporter.listener)`) and `close()` it after the collector:

- `key` (required) — the key from pharn.dev: 1 to 512 visible ASCII characters. Sent as
  `Authorization: Bearer <key>`, never in the URL, a log line or an error message.
- `url` — the intake (default `DEFAULT_PHARN_URL`): `https:`, or `http:` to `localhost`,
  `127.0.0.1` or `[::1]` for tests. A URL with a username or password is refused.
- `intervalMs` — how often the errors and request counts seen so far are sent, as one request
  (default 10000).
- `maxQueue` — requests waiting to be sent (default 10); when full, the oldest is dropped.
- `retries` — extra attempts after a network error, a timeout, a 5xx, a 408 or a 429 (default 3).
- `backoffMs` — wait before the first retry, doubled for each later one (default 1000).
- `unauthorizedBackoffMs` — after a 401 or 403, how long no request is sent (default 300000).
- `timeoutMs` — per-request timeout (default 10000).
- `closeTimeoutMs` — how long `close()` waits for the last requests before it aborts them
  (default 2000).
- `schemaVersion` — the version of the body, 1 (default) or 2 (see "Version 2" below).
- `runtime` — the runtime sent, `{ name: 'node', version }`. Default: with version 1 this process's;
  with version 2 the app's, from the agent's header line, without a `version` until one named it.
- `onError(error)` — called with the first failure after a success, and not again until a request
  succeeds; the message names the intake's origin, never the key or the path. Default: a process
  warning.

Each interval's errors are grouped by signature (as `errorSignature` computes it), origin, code and
commit, so every field a group sends is exact; the frames are those of the group's first error.
`listener.error` is synchronous: it hashes the error into a group and returns, and never waits on
the network. At most 100 groups are kept per interval; requests go out one at a time. `sent` counts
the errors the intake accepted. `dropped` counts every error not delivered: a new group past 100
in one interval, a group the payload cannot carry, a request dropped from a full queue, refused
(a 4xx, a redirect, which is never followed) or still failing after its retries, and errors still
waiting at `close()`. `noInAppFrames` counts requests, not errors: those the intake accepted whose
groups held not one in-app frame, so none of their errors points at a line of your repository. The
usual cause is a missing or wrong `--repo-root`; errors raised wholly in dependencies or Node's own
code count too. A request with `groups: []` does not. Memory is bounded by 100 groups plus `maxQueue` requests and the one in
flight.

The listener also counts each commit's requests in the interval (CORE-527), from the request counter
on the agent's sample lines (CORE-1147). With an older agent, which writes none, it counts one per
span plus the spans the agent dropped. A header line means a new process, counted from 0, and so
does a counter that goes down. Without a header line the count starts at the first sample line read,
and before that line only the spans read count ([`LIMITS.md`](./LIMITS.md) §6). An interval with
requests and no error is still sent, with `groups: []`, so the receiver can tell a commit that
served requests without errors from one that reported nothing; an interval with neither sends
nothing. At most 100 commits are counted per interval. `sent` and `dropped` count errors only: a
request that carries only counts adds nothing to either.

**The payload.** `buildPharnPayload(groups, runtime?, traffic?)` returns the version 1 body, or `undefined`
when no group and no commit's requests can be sent. Each field is copied by name; nothing is built by removing fields from a larger
object:

```json
{
  "schemaVersion": 1,
  "runtime": { "name": "node", "version": "22.18.0" },
  "groups": [
    {
      "signature": "v1:…64 hex digits…",
      "class": "TypeError",
      "code": "ERR_INVALID_ARG_TYPE",
      "origin": "uncaught",
      "frames": [
        {
          "inApp": true,
          "path": "src/routes/users.ts",
          "line": 12,
          "column": 7,
          "function": "loadUser"
        },
        { "inApp": false, "function": "Client.query" }
      ],
      "commit": "0123456789abcdef0123456789abcdef01234567",
      "count": 3,
      "firstSeen": 1795000000000,
      "lastSeen": 1795000004000
    }
  ],
  "traffic": [
    {
      "commit": "0123456789abcdef0123456789abcdef01234567",
      "requests": 1000,
      "dropped": 0
    },
    {
      "commit": "89abcdef0123456789abcdef0123456789abcdef",
      "requests": 64,
      "dropped": 136,
      "lowerBound": true
    }
  ]
}
```

- An in-app frame (`inApp: true`, with a `path`) sends its repository-relative `path`, `line`,
  `column`, `function` and `unmapped: true` when no source map mapped it (a receiver must not match
  that line against the source). Every other frame (a dependency, Node's own code, a frame that was
  not symbolized because `pharn-node-diagnostics serve` ran without `--repo-root`) sends `inApp: false` and its
  function name only. `file`, which is absolute, is never sent.
- `path` is relative to the repository only when the root is the repository. For an app in a folder
  of it, `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` (`apps/web`) puts that folder before every in-app path in
  `pharn-node-diagnostics serve` (also `--repo-subdir`), `pharn-node-diagnostics/observatory`, `reportNextError`,
  `reportError` and `wrapHandler`, before the signature is computed.
  `createErrorFrameSymbolizer` and `mapErrorFramesInProcess` do not read it: with a collector of
  your own, add the folder to each frame's `path` in the `symbolizeErrorFrames` function you pass.
  Give a frame whose `path` would be over 512 characters `inApp: false` and no `path`: one longer
  path makes the collector refuse all the frames of that error.
- Every string is checked against the schema's grammar first. A `code` or `commit` outside it is
  left out, a function name outside it is left out of its frame, and an in-app frame whose path is
  outside it (a `..` segment, a leading `/`, a `\`, a `:`) is sent as `inApp: false`. A group whose
  class is outside the class grammar is not sent (and counted in `dropped`). A class, code or
  function name that looks like a random token (20 or more letters and digits in a row, with digits
  in at least two places, that are not words and numbers such as `Base64ToUtf8ConversionError`) is
  treated as outside its grammar. The check does not cover frame paths.
- The message, the stack text, `causes`, `traceId`, `pid`, `route`, request paths, variable values and an
  environment name are never sent in this body: they are not on the allow-list, whatever
  `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES` says. A redacted message leaves only on a path of its own
  ("Redacted error messages" below).
  The signature's `flags` are not sent either; a receiver can tell an `unmapped` frame from the
  frame itself.
- `traffic` (optional) holds, per commit, counts only: `requests`, the HTTP requests served by every
  process on the stream, the same processes the errors come from, and `dropped`, always 0 with an agent that counts its requests. With an older
  agent they are the spans received and the spans dropped because the agent's span buffer or output
  queue was full, with `lowerBound: true` when `dropped` is above 0 (the commit served at least
  `requests` requests). No path, method or status is sent. A commit with no request data in the
  interval has no entry, and a payload with none has no `traffic` field: absent means "no request
  data" (a worker or queue consumer that serves no HTTP, or an idle interval), never 0 requests.
  From a serverless function `requests` is the number of `countRequest` calls and of
  invocations `wrapHandler` counted, and `dropped` is 0. An
  entry whose commit is outside the commit grammar, or whose counts are not safe integers, is not
  sent; `commit` is absent for a process that named none.

**Version 2.** The body `createPharnExporter` and the in-process reporters (`reportNextError`,
`countRequest`, `reportError`, `wrapHandler`) send with schema version 2. `groups` and `traffic` are those of version 1; three things differ:

- `batchId` — 32 random hex characters, made with the body and derived from nothing. Every attempt to
  send that body carries the same one, so a receiver drops a second body with a `batchId` it already
  has. Errors and counts that an in-process reporter puts back after a failed send leave
  later in a new body, with a new `batchId`.
- `sdk` — what built the body: `{ "name": "pharn-node-diagnostics", "version": "…" }`, this package's version.
- `runtime.version` — the app's Node.js version: from the agent's header line in a collector, the
  process's own in an in-process reporter. It is absent when the sender does not know it
  (an older agent, an error written before the header line) or when it is not three numbers (a nightly
  build), never replaced by the sender's. An exporter that reads a header line with another version
  sends what it holds first, so no body mixes two.

**Redacted error messages (off by default).** `createPharnContentExporter(options)` returns a
`PharnContentExporter`; subscribe and close it like `createPharnExporter`'s. It sends the messages the
collector has, so the app must run with `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1`. `pharn-node-diagnostics serve` creates one only with
`PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES=1` (or `true`), `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` and `PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL` all set. The
switch without a key or a usable address exits 2. So does an address equal to `PHARN_NODE_DIAGNOSTICS_PHARN_URL` or its
default. The address alone does nothing. With all three set, `pharn-node-diagnostics serve` prints one line at start
and adds `pharn.messagesSent` and `pharn.messagesDropped` to the `counts:` line. An exporter you create
in code does not read the switch.

- `key` (required) — sent as `Authorization: Bearer <key>`, and the key of the ids below. The endpoint
  therefore holds both the ids and the key that makes them. Whoever runs it can recover any value from a
  small set by trying them all: an IPv4 address, a numeric id or a short phone number, an email from a
  list.
- `url` (required) — the full address to post to; there is no default. `https:`, or `http:` to a
  loopback host, without a username or password. `DEFAULT_PHARN_URL` is refused: it takes error groups
  only.
- `timeoutMs` — per-request timeout (default 10000).
- `onError(error)` — as for `createPharnExporter`.

The first message of each group (signature and commit) in each 10 s window is redacted and queued; its
repeats in that window are skipped and not counted. There is one window for all groups, and it starts
with the first message after the last one ended. So a group seen at the end of a window and at the start
of the next sends two messages. At most 100 groups are taken per window. What is queued leaves after
10 s, or as soon as 100 messages wait, up to 100 in one request, one request at a time. A network error,
a timeout, a 429, 502, 503 or 504 gets up to 2 more attempts. They stop early when the answer's
`Retry-After` is longer than `timeoutMs`, and when `close()` is called. The queue holds 1000 messages
and drops the oldest; `close()` waits at most 2 s. `sent` counts the messages of requests the endpoint
accepted whole. `dropped` counts those not delivered: past the 100 groups, of an error the payload above
cannot carry, dropped from the queue, in a failed request, or rejected by the endpoint in a partial
success.

The body is OTLP/HTTP JSON logs, not compressed, with these fields only and one `resourceLogs` entry per
message. `pharn_node_diagnostics.error.signature`, `exception.type` and the commit are the `signature`, `class` and
`commit` of the group; `attributes` of the resource is `[]` without a commit:

```json
{
  "resourceLogs": [
    {
      "resource": {
        "attributes": [
          {
            "key": "vcs.ref.head.revision",
            "value": { "stringValue": "0123456789abcdef0123456789abcdef01234567" }
          }
        ]
      },
      "scopeLogs": [
        {
          "scope": { "name": "pharn-node-diagnostics" },
          "logRecords": [
            {
              "timeUnixNano": "1795000000000000000",
              "severityNumber": 17,
              "severityText": "ERROR",
              "attributes": [
                { "key": "exception.type", "value": { "stringValue": "Error" } },
                {
                  "key": "exception.message",
                  "value": { "stringValue": "connect ECONNREFUSED [id:3f9a1c0b7e52]" }
                },
                {
                  "key": "pharn_node_diagnostics.error.signature",
                  "value": { "stringValue": "v1:…64 hex digits…" }
                }
              ]
            }
          ]
        }
      ]
    }
  ]
}
```

Redaction reads the first 512 characters of a message. It removes characters that do not show, such as
zero-width ones and soft hyphens, and writes the rest in their plain form (Unicode NFKC: a full-width
`ｐ` becomes `p`). When the message is that long, its last word is left out, with the groups of digits
before it. These rules then apply in order:

1. These become `[secret]`: a PEM private key; what follows `authorization` or `cookie` (also
   `proxy-authorization`, `set-cookie`) and a sign, to the end of the line and over the indented lines
   after it; the word after `Bearer` or `Basic`, also in quotes or after a `:`; a URL with a username or password.
2. So does the value after a label and a sign. A label is a word that holds `pass`, `pwd`, `secret`,
   `token`, `key`, `user`, `login`, `email`, `e-mail`, `credential`, `session` or `signature`, or that
   has `auth`, `sid`, `pin`, `otp`, `cvv`, `cvc` or `pw` with no letter or digit before it. The words `id` or
   `name` may follow it. A sign is `:`, `=`, `=>` or `->`, after the label or its closing quote or
   bracket. A quoted value is masked up to its closing quote, any other to the end of the line and over
   the indented lines after it.
3. Nine or more digits become `[number]`: in a row, in groups with up to 6 spaces, dashes or parentheses
   between them, or with a comma between them.
4. What is left is read word by word. A URL is one word, up to a space, a quote or an angle bracket. A
   word that starts like a known key (`sk-`, `ghp_`, `AKIA`, `eyJ` and others) or looks like a random
   token becomes `[secret]`.
5. A word of letters stays, also with `_ $ # -` in it, up to 40 characters. It does not stay with a dot
   inside, or when a run of the letters A to Z in it looks random: 20 or more with no capital or only a
   first one, 16 or more capitals and nothing else, or 12 or more of which over a quarter are capitals.
   A number of up to 5 digits stays, also with a fraction, `%` or a unit such as `ms` or `MB`.
6. Every other word becomes `[id:…]`: the first 12 hex digits of its HMAC-SHA256 with `key`. The same
   value has the same id under one key, so an email address, an IP address or a UUID can be followed
   from one error to another without being shown.

The result is cut to 1024 characters. Redaction is best effort; what it lets through, and what it masks
without need, is in [`LIMITS.md`](./LIMITS.md) §6.

**`createPharnSender({ key, url?, timeoutMs? })`** sends one body with `send(payload, signal?)`:
one POST, no retry, no redirect followed, and a promise that never rejects and resolves with
`{ ok: true, status }` or `{ ok: false, status?, retry, unauthorized, retryAfterMs?, reason }`. It is
the piece an in-process reporter uses where there is no pipe into `pharn-node-diagnostics serve` (a serverless
function): build the body with `buildPharnPayload`, call `send`, and hand the promise to the
platform's `waitUntil` so the instance is not frozen mid-request. `reportNextError` does exactly
that for Next.js. Every request to pharn.dev carries `user-agent: pharn-node-diagnostics/<version> node/<version>`;
the body is not compressed.

**`reportNextError(error, request?, context?, options?)`** reports one error from Next.js's
`onRequestError` hook inside the app's own process, for a serverless function (Vercel and the
like), where there is no pipe into `pharn-node-diagnostics serve` and no timer is guaranteed after the response.
It builds the payload for that error (origin `handled`, through the same allow-list as above) and
starts one request; repeats of the error go in a later one ("Bursts" below). It returns `undefined`
at once and never throws; the hook must not await anything for it, because Next.js awaits
`onRequestError` before a route handler's 500. The request is handed to the platform's `waitUntil`,
read the way `@vercel/functions` reads it
(`globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(promise)`, no dependency),
so the function is not frozen mid-send; where there is none, it runs on its own, bounded by
`timeoutMs` for each request. It starts on the next turn of the event loop, so not even the first
`fetch` call runs inside the hook. Importing `pharn-node-diagnostics/pharn` starts no sampler and no
request tracing (only `pharn-node-diagnostics/agent` does), so on a function the reporter costs nothing
until a request fails. `request` and `context` are accepted so the hook's arguments pass straight
through; nothing of them is sent (no path, header or route). `reportNextError` never sends the
error's message, redacted or not: `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` does nothing here. In a process that also
runs the agent, `context.routePath` is used there, as said below, and the error line it hands to the agent
is like any `captureError` line: it has the message only with `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1`, and a
`pharn-node-diagnostics serve` with `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES=1` then treats it as any other error. Covered by
[`examples/nextjs-app`](../examples/nextjs-app/README.md#on-a-serverless-function):

```ts
// instrumentation.ts
import type { Instrumentation } from 'next';

export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { reportNextError } = await import('pharn-node-diagnostics/pharn');
    reportNextError(error, request, context);
  }
};
```

- `key` — the key from pharn.dev (default `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`). Without a key nothing is sent and
  `fetch` is never called.
- `previewKey` — the key used where `VERCEL_ENV` is set and is not `production` (a preview or
  development deployment; default `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY`). Without it nothing is sent from
  there: a preview runs the pull request's head commit, which CI did not test, and no environment
  name is sent, so its errors need a key of their own.
- `url` — the intake (default `PHARN_NODE_DIAGNOSTICS_PHARN_URL`, else `DEFAULT_PHARN_URL`), with the sender's
  rules: `https:`, or `http:` to a loopback host.
- `schemaVersion` — the version of the body, 1 or 2 (default `PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION`, else 1).
- `timeoutMs` — per-request timeout (default 5000).
- `root` — the app's root (default `process.cwd()`): a frame whose file lies inside it and outside
  `node_modules` is in-app, sent with its path relative to it, after the folder in
  `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` when that is set. Leave the variable unset when `root` is the repository.
- `env` — where the keys, the URL, the schema version, the commit, `VERCEL_ENV` and `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` are read
  (default `process.env`). A `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` that cannot be used (a leading `/`, a `..`, over
  200 characters, a character outside the path grammar) gives one process warning per process, not a
  call to `onError`, and the paths are sent without the folder.
- `onError(error)` — called with the first failure after a success, and not again until a send
  succeeds; the message names the intake's origin, never the key. Default: a process warning.

The commit is read as the agent reads it (`PHARN_NODE_DIAGNOSTICS_COMMIT`, then the revision in
`OTEL_RESOURCE_ATTRIBUTES` when it is a commit, then `VERCEL_GIT_COMMIT_SHA` and the other platform
variables). The frames are mapped in-process with `mapErrorFramesInProcess`
(relative to `root`) after the hook has returned: a frame whose chunk has its `.map` next to it is
sent with its source path and line (`lib/thrower.ts`, line 3), which needs
`addNextServerSourceMapsToTraces` in `next.config` (see "Error frames on a serverless function"
under the collector); any other frame is sent at its built position (a Next.js chunk such as
`.next/server/chunks/ssr/[root-of-the-server]__….js`, line 1) with `unmapped: true`, never a guessed
source line. The requests counted by `countRequest` and not yet sent go with the error, as the
payload's `traffic`.

**With the agent in the process** (a Next.js server; see "Reporting handled errors" under
`pharn-node-diagnostics/agent`) `reportNextError` also records the error as `captureError` does, with or without
a key, and puts the route template on the error line and on the failed request's span, as `route`:

- The template is `context.routePath`, which Next.js takes from the app's files: `/blog/[slug]`, never
  `/blog/hello`. The route goes to the trace of the request in whose async context the hook runs.
- For an App Router error of a revalidation or a failed prerender Next.js can pass the file's entry
  (`/(shop)/blog/[slug]/page`). Route groups (`(shop)`), parallel slots (`@modal`) and the last `/page` or
  `/route` are taken off. An intercepting segment such as `(.)photo` stays.
- An error thrown in the proxy (`proxy.ts`) is not recorded: Next.js 16.4.6 does not call `onRequestError` for
  it in the Node.js runtime.
- Without a `routePath`, or with one that does not start with `/`, no route is recorded: the error has the
  route another integration recorded for the request (Express under a custom server), or none.
- What was run in a real Next.js app, and what was not, is in [`LIMITS.md`](./LIMITS.md) section 3.

While the agent of `pharn-node-diagnostics/observatory` takes errors, `reportNextError` does only that: the
observatory's worker thread sends the error, once, and `options` are not used. When that agent takes none,
`reportNextError` sends the error itself, as without the observatory: in the first milliseconds, before the
agent has read its config, after `close()`, after the worker thread failed, and when a config file turns the
agent off.

**Bursts.** Each instance limits what it sends:

- The first error of a kind (one class, code and stack) leaves at once. Its repeats leave together
  when the running second ends, as one group with their `count`, `firstSeen` and `lastSeen`. The
  promise handed to `waitUntil` for a repeat lasts until then. The second is one per instance and
  starts with the first error after the last one ended, so an error first seen late in it has a
  shorter one. A request that leaves earlier, for another error, takes the repeats counted so far.
- At most 10 requests are in flight. An error past that is held and counted, and leaves with the next
  request.
- After a network error, a timeout, a 5xx, a 408 or a 429 the errors of that request are held again,
  and nothing is sent for 5 s, request counts included. A 429's usable `retry-after` replaces the
  5 s: at least 1 s, at most 60 s. No timer runs for the pause: what was held leaves with the first
  error reported or request counted after it. If the second after an earlier error is still running,
  a counted request leaves it to that second's end.
- At most 50 different errors are held at once. One past that is not sent, and is reported through
  `onError` like any failure.
- After any other failure (a redirect, a 400, a 401 or another 4xx) the errors of that request are not
  sent again, and sending does not pause.

**`countRequest()`** counts one request the function instance serves. Without it pharn.dev gets errors
from a serverless function but cannot tell "no errors since the deploy" from "no requests". Call it
once per request, first thing in a route handler, a Server Action or a page rendered per request
(`dynamic = 'force-dynamic'`, or after `await connection()`):

```ts
// app/api/orders/route.ts
import { countRequest } from 'pharn-node-diagnostics/pharn';

export async function GET(): Promise<Response> {
  countRequest();
  return Response.json(await loadOrders());
}
```

- It is synchronous, never throws, starts no timer and makes no network request of its own per call.
  The count leaves with the next `reportNextError`, or on its own when a request is counted a minute
  or more after the first unsent one: at most one such request a minute, handed to `waitUntil` like
  an error's. When errors wait after a pause ("Bursts" above), the first request counted after it
  sends them, with the count.
- Two calls in one request count it twice, and the error rate reads low. A Server Action that calls
  `revalidatePath` or sets a cookie renders its page again in the same request, so leave the call
  out of that action when the page has it.
- It takes no options: the key, the preview key, the URL, the schema version and the commit come from
  the environment variables `reportNextError` reads. An error's send takes the unsent counts to its
  own key, URL and commit, in its schema version, so if you pass `key`, `previewKey`, `url`,
  `schemaVersion` or `env` to `reportNextError`, set the same values in the process environment too. Without a key nothing is counted and `fetch` is never
  called; nothing is counted during `next build` either.
- The count belongs to the instance, whichever copy of the module a bundler gave each route.
- After a network error, a timeout, a 5xx, a 408 or a 429 the counts go with a later send. Any
  other failure loses them. A failed send of counts is a process warning, once until a send succeeds;
  `reportNextError`'s `onError` is not called for it. When a counted request sends errors that waited
  after a pause, a failure goes to the `onError` those errors were reported with, unless the counts
  were due on their own by then (a minute after the first unsent one): then it is a process warning.
- Node.js runtime only. Do not use it in an app whose output goes to `pharn-node-diagnostics serve` with a key: its
  requests would be counted twice.

**`wrapHandler(handler, options?)`** is for a serverless function without Next.js, AWS Lambda first. It
returns a handler that takes the same arguments, counts each invocation and reports an error the
handler throws:

```ts
import { wrapHandler } from 'pharn-node-diagnostics/pharn';

export const handler = wrapHandler(async (event: { orderId: string }) => {
  return await loadOrder(event.orderId);
});
```

- **The outcome is the handler's.** Its result is returned and its error thrown again, the same value,
  whatever happens to the request.
- **It waits.** Lambda freezes the instance once the handler has returned and has no `waitUntil`, so an
  invocation that starts a request waits for its end: at most `timeoutMs`, and at most the time the
  context's `getRemainingTimeInMillis()` says is left less 500 ms. One that starts none waits only
  for a request an earlier invocation left unfinished, within the same limits. A repeat within a second
  does not wait for that second: it leaves when the handler ends.
- **Counts** follow `countRequest`'s rule: they leave with the next error, or on their own with an
  invocation a minute or more after the first unsent one. Do not call `countRequest()` in a wrapped
  handler, or the invocation is counted twice.
- **Payload**: what `reportNextError` sends, origin `handled`. Nothing of the event or the context is
  sent. It never sends a message, redacted or not: `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` does nothing here. Without a
  key nothing is counted and `fetch` is never called.
- **Options** are those of `reportNextError` above, in `ErrorReporterOptions`. Set the commit in
  `PHARN_NODE_DIAGNOSTICS_COMMIT`: none of the platform variables Pharn Node Diagnostics reads is Lambda's.
- **Async handlers only.** A handler that answers through a callback is refused by the types. With
  `Handler` from `@types/aws-lambda`, annotate the wrapped export
  (`export const handler: Handler<E, R> = wrapHandler(async (event) => { ... })`), not the inner
  function: that type also allows a callback, so `wrapHandler` refuses it. For a streaming handler wrap
  the function first: `awslambda.streamifyResponse(wrapHandler(fn))`.

**`reportError(error, options?)`** reports one error in the same way, for a handler that catches its
errors itself. It never rejects. Await it before the handler returns; where the platform has a
`waitUntil` the request is also handed to it:

```ts
import { reportError } from 'pharn-node-diagnostics/pharn';

export const handler = async (event: { orderId: string }) => {
  try {
    return { statusCode: 200, body: await loadOrder(event.orderId) };
  } catch (error) {
    await reportError(error);
    return { statusCode: 500 };
  }
};
```

Outside a wrapped handler it waits for the request to end. It does not see the context, so only
`timeoutMs`, which bounds each request, limits that wait: set it below the function's own timeout (Lambda's default is 3 s). Inside
a handler wrapped with `wrapHandler` its promise resolves at once, and the wrapper waits for the request
when the handler ends, within the limits above. Report an error there or throw it, not both: that counts
it twice. `reportError` counts no invocation. "Bursts" above applies to both functions, except that no
repeat waits past the end of the handler. `reportError` never sends a message, redacted or not:
`PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` does nothing here.

What the count misses or counts twice is in [`LIMITS.md`](./LIMITS.md) section 7.

**The schemas.** [`schema/production-errors.v1.json`](./schema/production-errors.v1.json) and
[`schema/production-errors.v2.json`](./schema/production-errors.v2.json) are the first copies of the
schemas a receiver validates against (pharn-app CORE-501 copies version 1 to
`docs/product/schema/production-errors.v1.json`); both ship in the npm package, under `docs/schema/`.
They are closed at every level, and every string is capped and pattern-checked. Pharn Node Diagnostics' tests
validate payloads against them with ajv and check that their patterns equal the builder's
(`src/pharn/pharn-payload.test.ts`). A closed schema changes only by a new version, never by an added
field, and the receiver accepts the previous version for at least one minor release: add a new file
and its builder, then copy each file to pharn-app. The `traffic` list (CORE-527) was added to
version 1 as an optional field before this rule, with `groups` allowed to be empty, so every earlier
body still validates.

## `pharn-node-diagnostics/observatory`

The pharn.dev link inside a server's own process
([`decisions/0003-OBSERVATORY-CLIENT.md`](./decisions/0003-OBSERVATORY-CLIENT.md)). Importing it, or
preloading it with `--import` or `--require`, starts the agent with an output in memory, and one worker
thread that runs the collector and the exporter of `pharn-node-diagnostics/pharn` until the process ends.
Load it instead of `pharn-node-diagnostics/agent`, on its own: an app that also imports the agent entry, for
`captureError`, still gets one agent, and it writes nothing to stdout. When the agent entry was loaded
first, this one prints a warning and does nothing. `reportNextError` in the same process hands its error to
the agent and leaves the send to this thread, so the error is sent once. When the agent is off, for example
after `close()`, `reportNextError` sends the error itself.

```bash
PHARN_NODE_DIAGNOSTICS_PHARN_KEY=<key> node --import pharn-node-diagnostics/observatory dist/server.js
```

**Runtime exports**

- `close` — `() => Promise<void>`: sends the errors and request counts seen so far, ends the worker
  thread and stops the agent; it takes about 5 seconds at most. It never rejects, and does nothing
  when the observatory is not running. Await it before `process.exit()` in a shutdown handler, and after
  a `captureError` in the same tick as the exit: that error has not reached the thread yet. Requests after
  the agent's last sample (one a second by default) are not counted, also when `close()` is awaited

It exports no types.

| Variable                                      | Meaning                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`            | The key. Without it nothing starts: no worker thread, no connection, one line on stderr          |
| `PHARN_NODE_DIAGNOSTICS_PHARN_URL`            | The intake's address, for tests (default `DEFAULT_PHARN_URL`)                                    |
| `PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION` | The version of the body, 1 (default) or 2                                                        |
| `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`            | The repository root as deployed (default the working directory); in-app paths are relative to it |
| `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR`          | The app's folder in a monorepo, put before every in-app path                                     |

The commit comes from the variables the agent reads. The agent's own settings apply too, with three
differences: `output` is ignored, except that `none` turns everything off; error messages are never
recorded; and no span is written. This mode never sends a message, redacted or not:
`PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` does nothing here. Error frames are mapped in the worker thread, as
`mapErrorFramesInProcess` does.

On the process's exit, also after an uncaught error, it blocks for at most 2 seconds while the thread
sends what is left. When that fails, one line on stderr says so. The exit code does not change. If the
thread fails to start or dies, one `[pharn-node-diagnostics] agent disabled` line says why and the app runs on without
Pharn Node Diagnostics. What this mode does not see is in [`LIMITS.md`](./LIMITS.md) sections 2 and 6.

## `pharn-node-diagnostics/express`

Two Express middlewares: one records which route served a request, the other reports the errors your
routes throw. Express is not a dependency: this module never imports it. Importing it does not start
the agent, so load `pharn-node-diagnostics/agent` too; while the agent is not running, both middlewares
only call `next`.

**Runtime exports**

- `requestMiddleware` — `(req, res, next)`: puts the matched route's pattern on the request's span
  and on its errors, as `route`
- `errorMiddleware` — `(err, req, res, next)`: records the route, reports the error as `captureError`
  does, for the request it was given, then calls `next(err)`

It exports no types. Both functions fit `app.use` in `@types/express`.

```js
import 'pharn-node-diagnostics/agent';
import express from 'express';
import { errorMiddleware, requestMiddleware } from 'pharn-node-diagnostics/express';

const app = express();
app.use(requestMiddleware);

app.get('/users/:id', async (req, res) => {
  res.json(await loadUser(req.params.id));
});

app.use(errorMiddleware);
```

**Placement.** Register `requestMiddleware` before your routes, and `errorMiddleware` after them but
before any error handler of your own that answers the request, since Express stops there. Pass the
functions themselves; they take no options. `errorMiddleware` also works alone: it records the route
of each request that fails, and the other requests' spans have no `route`. Alone, it has no route for
an error your code already passed to `captureError`, or for one raised after the response finished.
Register both.

**Errors.** A handler that throws, one whose promise rejects (Express 5) and `next(err)` each give one
`error` line with origin `handled`, the request's `traceId` and its `route`. This holds wherever
`next(err)` is called from, a `data` or `end` listener on `req` included, until the response has
finished. Express 4 does not forward a rejected promise: there, an async handler must catch its error
and pass it to `next`. The response does not change: the error goes on to your next error handler, or
to Express's default one. The rules of [`captureError`](#reporting-handled-errors-captureerror) apply:
at most 10 handled error lines per second, and the same error object once per request or
`runWithTrace` call.

An error whose `status` or `statusCode` is an integer from 400 to 499 is left out: a body that
`express.json()` cannot parse, a 404 made with `http-errors`. Any client can cause these, and they would
use up the 10 lines a second that your 500s need. An error that carries a 4xx status from an upstream
call (an HTTP client's error, an SDK's) is left out too, even if your app answers 500: call
`captureError(err)` yourself for one you want reported. An error with no status of its own is reported,
also when your app answers it with a 4xx. The span keeps the status code either way.

**The route template.** `route` is the path of the matched route as your code declares it
(`req.route.path`), cut to 256 characters. It is absent when no route matched, or when the path is not
a string, a regular expression or an array of them:

| Case                                                                                                                                         | `route`                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `app.get('/users/:id')`                                                                                                                      | `/users/:id`                                            |
| `app.use('/users', router)` with `router.get('/:id')`                                                                                        | `/:id`                                                  |
| `app.use('/users/:userId', router)` with `router.get('/orders/:orderId')`                                                                    | `/orders/:orderId`                                      |
| Nested routers and mounted apps                                                                                                              | the innermost route's own pattern                       |
| `router.get('/')` or `router.get('')`                                                                                                        | `/`                                                     |
| `app.get(['/a', '/b/:id'])`                                                                                                                  | `/a,/b/:id`: `req.route` does not say which one matched |
| `app.get(/^\/fly$/)`                                                                                                                         | the regular expression's source, `/^\/fly$/`            |
| A 404 where no route matched, `express.static`, an `app.use` handler, an automatic `OPTIONS` answer, an error before a match                 | absent                                                  |
| A route matched, then something else answered: it called `next()`, or a `HEAD` request met a path that has only, say, a `POST` route (a 404) | the last matched route                                  |

The mount path is left out because `req.route` does not have it and `req.baseUrl` has it only as the
text of the request (`/users/42`), so `router.get('/:id')` mounted at `/users` and at
`/orders` reads `/:id` in both.

The middlewares never read `req.baseUrl`, `req.url`, `req.originalUrl` or `req.params`, so `route`
holds no value from the request, unless your code puts one there: by setting `req.route` itself, or by
declaring a route from request text. The span still has the raw `path`.

**Where it goes.** The collector keeps `route` on its spans and on the errors its windows list, and
each window keeps the median request time per route (`routes`). The dashboard shows it in the commit
comparison, under "Since the last commit change". The OTLP export sends it
as `http.route` and in the span name with the `metadata` profile, unless it
[looks private](../README.md#what-each-profile-sends), and not with the default one. The pharn.dev
link does not send it.

CI tests Express 5; Express 4 was checked by hand. [`LIMITS.md`](./LIMITS.md) section 3 says what a
route template cannot tell you.

## `pharn-node-diagnostics/fastify`

One Fastify plugin: it records which route served a request and reports the errors your routes throw.
Fastify is not a dependency: this module never imports it. Importing it does not start the agent, so
load `pharn-node-diagnostics/agent` too; while the agent is not running, the plugin's hooks do nothing.

**Runtime exports**

- `pharnNodeDiagnosticsPlugin` — a Fastify plugin with an `onRequest` hook, which puts the matched route's template
  on the request's span and on its errors, as `route`, and an `onError` hook, which reports the error
  as `captureError` does, for the request it was given

It exports no types. The function fits `app.register` in Fastify's own types.

```js
import 'pharn-node-diagnostics/agent';
import fastify from 'fastify';
import { pharnNodeDiagnosticsPlugin } from 'pharn-node-diagnostics/fastify';

const app = fastify();
app.register(pharnNodeDiagnosticsPlugin);

app.get('/users/:id', async (request) => loadUser(request.params.id));
```

**Placement.** Register it on the root instance, before your hooks, routes and other plugins. It takes
no options and needs no `fastify-plugin` around it: its hooks apply to the instance it is registered on
and to every plugin registered there, before or after it. Registered inside one of your plugins, it
covers only the routes of that plugin and of the plugins inside it.

Fastify runs hooks in the order they were added, so an `onRequest` hook added before the plugin that
answers the request itself (a 401, say) leaves that span without a `route`. An error such a hook throws
is still reported, with its route.

**Errors.** A handler that throws, one whose promise rejects and `reply.send(error)` each give one
`error` line with origin `handled`, the request's `traceId` and its `route`. So does every other error
Fastify passes to `onError` hooks, such as one from another hook, unless it has a 4xx status (below).
The response does not change: your error handler, or Fastify's default one, gets the same error.
The rules of [`captureError`](#reporting-handled-errors-captureerror) apply: at most 10 handled error
lines per second, and the same error object once per request or `runWithTrace` call.

An error whose `statusCode` or `status` is an integer from 400 to 499 is left out: a failed schema
validation, a body Fastify cannot parse, an unknown content type, a 404 made with `http-errors`. Any
client can cause these, and they would use up the 10 lines a second that your 500s need. An error that
carries a 4xx status from an upstream call (an HTTP client's error, an SDK's) is left out too, even if
your app answers 500: call `captureError(error)` yourself for one you want reported. An error with no
status of its own is reported whatever the reply's status, as in
`reply.code(400).send(new Error('bad id'))`. The span keeps the status code either way.

Fastify does not pass these to `onError`, so they are not reported:

- an error your own error handler throws; the error it was handling is reported
- an error thrown after the response was sent, or in an `onResponse` hook
- a stream sent with `reply.send(stream)` that fails after its first bytes went out: the client's read
  fails and the span is marked `aborted`. A stream that fails before any byte is sent is reported
- a plain object sent with an error status, as in `reply.code(400).send({ error: 'bad id' })`

**The route template.** `route` is the URL of the matched route as your code declares it, with the
prefixes of the plugins around it (`request.routeOptions.url`), cut to 256 characters. It is absent when
no route matched:

| Case                                                                                                                          | `route`                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `app.get('/users/:id')`                                                                                                       | `/users/:id`                                                            |
| `app.get('/:id')` in a plugin with the prefix `/users`                                                                        | `/users/:id`                                                            |
| `app.get('/orders/:orderId')` in a plugin with the prefix `/users/:userId`                                                    | `/users/:userId/orders/:orderId`                                        |
| `app.get('/')` in a plugin with the prefix `/v1`                                                                              | `/v1`, for a request to `/v1/` too (on Fastify 4 that one reads `/v1/`) |
| `app.get('/files/*')`, `app.get('/posts/:id?')`, `app.get('/orders/:id(^[0-9]+$)')`                                           | as declared                                                             |
| An automatic `HEAD` answer                                                                                                    | that of the `GET` route                                                 |
| A 404 where no route matched, a path that has only a route of another method, `reply.callNotFound()`, a URL that is malformed | absent, also when your own not-found handler answers or throws          |

The plugin never reads `request.url`, `request.originalUrl` or `request.params`, so `route` holds no
value from the request, unless your code declares a route from request text. The span still has the raw
`path`.

**Where it goes.** As with [the Express middlewares](#pharn-node-diagnosticsexpress).

CI tests Fastify 5 (5.12.10). The plugin's tests were also run once by hand, not in CI, on three
releases of Fastify 4, whose types accept the plugin too (checked on 4.29.1 and 4.10.0):

- 4.29.1: as on Fastify 5, except the `/v1/` row above
- 4.10.0: as on 4.29.1. One response differs, which is Fastify's own doing: when an error handler throws
  another error, 4.10 answers with the first error's body. The plugin still reports one error
- 4.9.2: errors are reported with the request's `traceId`, but no span and no error has a `route`:
  `request.routeOptions` came with 4.10

[`LIMITS.md`](./LIMITS.md) section 3 says what a route template cannot tell you.

## `pharn-node-diagnostics/hono`

One handler for Hono's `app.onError`: it reports the error, with the route that served the request, then
answers. It works where Pharn Node Diagnostics runs: Node.js 22.18 or later, with `@hono/node-server`. Bun, Deno and
Cloudflare Workers are not covered. Hono is not a dependency: this module never imports it, so you pass it
`routePath` from `hono/route`. Importing it does not start the agent, so load `pharn-node-diagnostics/agent`
too; while the agent is not running, the handler only answers.

**Runtime exports**

- `errorHandler` — `errorHandler(routePath, handler?)`: returns a handler for `app.onError` that puts the
  matched route's template on the request's span and on the error, as `route`, reports the error as
  `captureError` does, then answers with `handler(error, c)`, or as Hono's default handler does when you
  pass none

It exports no types. In `app.onError`, `error` and `c` of your handler have the types Hono gives them.

```js
import 'pharn-node-diagnostics/agent';
import { serve } from '@hono/node-server';
import { errorHandler } from 'pharn-node-diagnostics/hono';
import { Hono } from 'hono';
import { routePath } from 'hono/route';

const app = new Hono();
app.get('/users/:id', async (c) => c.json(await loadUser(c.req.param('id'))));

app.onError(errorHandler(routePath));
// With a handler of your own:
// app.onError(errorHandler(routePath, (error, c) => c.json({ error: 'failed' }, 500)));

serve(app);
```

**Placement.** Call `app.onError` once, on the app you serve; Hono keeps only the last handler. It also
gets the errors of the apps mounted with `app.route()`, except of one that has an `onError` of its own:
Hono answers that app's errors there. Wrap that handler too:
`sub.onError(errorHandler(routePath, itsHandler))`. Do not add one to a mounted app that has none: Hono
would then answer its errors there, with its default answer, and no longer in the handler of the app you
serve.

**Errors.** Each error Hono passes to `onError`, from a handler or from middleware, gives one `error` line
with origin `handled`, the request's `traceId` and its `route`. The response does not change: an
`HTTPException` still answers with its own response, and any other error with your handler's or Hono's 500,
which also prints the error on stderr as before. The rules of
[`captureError`](#reporting-handled-errors-captureerror) apply: at most 10 handled error lines per second,
and the same error object once per request or `runWithTrace` call. An error whose `status` or `statusCode` is an
integer from 400 to 499 is left out, so an `HTTPException` with a 4xx status gives no line: any client
can cause those, and they would use up the 10 lines a second that your 500s need. The span of such a request keeps its `route` and status code. An error that carries a 4xx status from an upstream call is left out too, even
if your handler answers 500: call `captureError(error)` yourself for one you want reported.

The request is found in `c.env.incoming`, where `@hono/node-server` puts it. Without it (`app.request()` in
a test, or a `fetch` of your own that does not pass `env` on) the error is reported without a `route`,
whatever its status.

**The route template.** `route` is the pattern of the route that threw, as your code declares it, with the
paths of `app.route()` and `basePath()` before it, cut to 256 characters. Only a request that fails gets
one: the spans of other requests have no `route`, so request times per route cover failed requests only.

| Case                                                                           | `route`                                                   |
| ------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `app.get('/users/:id')`                                                        | `/users/:id`                                              |
| `app.route('/users/:userId', orders)` with `orders.get('/orders/:orderId')`    | `/users/:userId/orders/:orderId`                          |
| `app.get('/posts/:id?')`, `app.get('/posts/:id{[0-9]+}')`                      | as declared                                               |
| The handler throws, with middleware on `/api/*` around it                      | the handler's                                             |
| Middleware on `/api/*` throws                                                  | that of the first route after it that matches the request |
| No route matched, or only patterns that end in `*` (`app.get('/files/*')` too) | absent                                                    |

A pattern that ends in `*` is never the `route`, because middleware is registered with one. When
middleware on such a pattern throws, the next matching route in the order your code registers them is
taken: an error thrown by middleware on `GET /users/me` has `/users/me`, even when `/users/:id` is
registered after it and matches too. The handler never reads the request's URL, path or parameters, so
`route` holds no value from the request, unless your code declares a route from request text. The span
still has the raw `path`.

**Where it goes.** As with [the Express middlewares](#pharn-node-diagnosticsexpress).

CI tests Hono 5. Hono 4.13.28 and 4.9.9 were checked by hand, with the same results. From 4.8.0 to 4.9.8
`routePath` ignores the index this handler passes: an error that middleware on `/api/*` throws before the
handler runs has no `route`, and a handler's error has its own as above. Before 4.8.0 there is no
`hono/route`. [`LIMITS.md`](./LIMITS.md) section 3 says what a route template cannot tell you.

## `pharn-node-diagnostics/nestjs`

One wrapper for a NestJS exception filter: it reports the exception, with the route that served the
request, then the filter you pass in answers. It works on Nest's Express adapter and its Fastify one.
NestJS is not a dependency: this module never imports it. Importing it does not start the agent, so load
`pharn-node-diagnostics/agent` too; while the agent is not running, only your filter runs.

**Runtime exports**

- `exceptionFilter` — `exceptionFilter(filter)`: returns a filter that puts the matched route's template
  on the request's span and on the error, as `route`, reports the exception as `captureError` does, then
  answers with `filter`: Nest's `BaseExceptionFilter`, or one of your own

It exports no types. The filter it returns has the type of the one you pass.

```js
import 'pharn-node-diagnostics/agent';
import { exceptionFilter } from 'pharn-node-diagnostics/nestjs';
import { BaseExceptionFilter, NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule);
app.useGlobalFilters(exceptionFilter(new BaseExceptionFilter(app.getHttpAdapter())));
await app.listen(3000);
```

`BaseExceptionFilter` is the filter Nest answers with when you register none. Pass it the adapter: one
built by hand without it throws, and the client gets a different 500.

**Placement.** Nest runs one filter per exception: a matching one of the method, then of the controller,
then the last global one registered that matches. So:

- register this one before your other global filters, or it runs instead of them
- wrap each filter of your own whose errors you want reported, also in `@UseFilters`:
  `exceptionFilter(new MyFilter())`. A wrapped filter keeps the types of its `@Catch()`. An error that a
  filter you did not wrap catches is not reported

An app with filters provided as `APP_FILTER` registers this one as the first `APP_FILTER` of its root
module instead, because a filter of `useGlobalFilters` always runs before the provided ones:

```js
import { exceptionFilter } from 'pharn-node-diagnostics/nestjs';
import { APP_FILTER, BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';

// In the root module's `providers`, before the other APP_FILTER entries:
const reportErrors = {
  provide: APP_FILTER,
  inject: [HttpAdapterHost],
  useFactory: ({ httpAdapter }) => exceptionFilter(new BaseExceptionFilter(httpAdapter)),
};
```

**Errors.** Each exception Nest passes to the filter gives one `error` line with origin `handled`, the
request's `traceId` and its `route`. The response does not change: the filter you passed in answers. The
rules of [`captureError`](#reporting-handled-errors-captureerror) apply: at most 10 handled error lines
per second, and the same error object once per request or `runWithTrace` call.

An exception whose `status` or `statusCode` is an integer from 400 to 499 is left out: a
`NotFoundException`, a failed validation, a body that cannot be parsed. Any client can cause these, and
they would use up the 10 lines a second that your 500s need. An error that carries a 4xx status from an
upstream call is left out too, even if your app answers 500: call `captureError(error)` yourself for one
you want reported. The span keeps the status code either way.

**GraphQL and other contexts.** Nest gives global filters the errors of GraphQL resolvers too, and
`BaseExceptionFilter` cannot answer those: with or without Pharn Node Diagnostics it throws
`response.status is not a function`. In such an app, wrap a filter that leaves them to GraphQL:

```js
const http = new BaseExceptionFilter(app.getHttpAdapter());
app.useGlobalFilters(
  exceptionFilter({
    catch(error, host) {
      if (host.getType() !== 'http') throw error;
      return http.catch(error, host);
    },
  }),
);
```

Outside HTTP, or where Nest has no request to give, the error is reported in the current trace, with no
route from this filter. A 4xx is left out there too. This was checked through Nest's external context
creator, which runs resolvers, not with `@nestjs/graphql` itself.

**The route template.** `route` is the full pattern Nest registered the route with, cut to 256 characters:
the global prefix, the version, the path `RouterModule` mounts the module under and the paths of the
controller and the handler. A global filter is not told which controller or handler failed (`getClass()`
and `getHandler()` give `null` there), so the pattern is read from the router: `req.route.path` on
Express, `request.routeOptions.url` on Fastify.

| Case                                                                                    | `route`                                               |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `@Controller('users')` with `@Get(':id')`                                               | `/users/:id`                                          |
| The same with the global prefix `api` and URI versioning, version `1`                   | `/api/v1/users/:id`                                   |
| The same in a module that `RouterModule` mounts under `admin`                           | `/admin/users/:id`                                    |
| `@Get('files/*path')` on Express, `@Get('files/*')` on Fastify                          | `/users/files/*path`, `/users/files/*`                |
| No route matched                                                                        | absent                                                |
| A Nest middleware throws                                                                | absent                                                |
| On Express, a middleware bound to one HTTP method ran, and it threw or no route matched | can be the middleware's own pattern, such as `/*path` |
| A body that cannot be parsed (a 400, so only the span)                                  | absent on Express, the route's on Fastify             |

The filter never reads the request's URL, path or parameters, so `route` holds no value from the request,
unless your code declares a route from request text. The span still has the raw `path`.

**Successful requests.** Only a request whose exception reaches this filter gets a `route` from it. For the
others too, add the integration of your adapter:

- Express: `app.use(requestMiddleware)`, from [`pharn-node-diagnostics/express`](#pharn-node-diagnosticsexpress)
- Fastify: `await app.register(pharnNodeDiagnosticsPlugin)`, from
  [`pharn-node-diagnostics/fastify`](#pharn-node-diagnosticsfastify). Without this filter the plugin reports no
  error of a Nest handler: Nest's filters answer before Fastify's `onError` hooks

**Where it goes.** As with [the Express middlewares](#pharn-node-diagnosticsexpress).

CI tests NestJS 12 (12.7.6) on both adapters. The same two test files were run by hand, not in CI, on
11.2.15 and 10.4.22, and passed, with one change on 10.4.22: its Express 4 has no `*path`, so the wildcard
route of the Express test was `files/*`, and `route` was `/users/files/*`. [`LIMITS.md`](./LIMITS.md)
section 3 says what a route template cannot tell you.

## `pharn-node-diagnostics/nextjs`

One function for the `onRequestError` hook of a Next.js app (15 and later) that runs as a long-lived
server: it reports the error Next.js caught, with the route that served the request. It opens no
connection. Next.js is not a dependency: this module never imports it. Importing it does not start the
agent, so load `pharn-node-diagnostics/agent` in `register()` too; while the agent is not running, the
function does nothing.

**Runtime exports**

- `reportNextError` — `reportNextError(error, request?, context?)`: puts the route template on the failed
  request's span and on the error, as `route`, and reports the error as `captureError` does

It exports no types: the arguments are typed `unknown`, so the ones Next.js passes to the hook fit.

`instrumentation.ts` is under "Reporting handled errors" in
[`pharn-node-diagnostics/agent`](#reporting-handled-errors-captureerror), and
[`examples/nextjs-app`](../examples/nextjs-app/) runs it. Keep the `NEXT_RUNTIME` check: the function needs
Node core and must not load in the Edge runtime.

**Errors.** Each call gives one `error` line with origin `handled` and the `traceId` of the request in
whose async context the hook runs. It returns at once and never throws, so there is nothing to await. The
rules of [`captureError`](#reporting-handled-errors-captureerror) apply: at most 10 handled error lines per
second, and the same error object once per request. An error whose status is 400 to 499 is reported too.
`request` is taken so that you can pass the hook's arguments through; nothing of it is read.

**The route template.** `route` is `context.routePath`, cut to 256 characters. Next.js takes it from the
app's files: `/blog/[slug]`, never `/blog/hello`.

- For an App Router error of a revalidation or a failed prerender Next.js can pass the file's entry
  (`/(shop)/blog/[slug]/page`). Route groups (`(shop)`), parallel slots (`@modal`) and the last `/page` or
  `/route` are taken off. An intercepting segment such as `(.)photo` stays.
- An error thrown in the proxy (`proxy.ts`) is not recorded: Next.js 16.4.6 does not call `onRequestError`
  for it in the Node.js runtime.
- Without a `routePath`, or with one that does not start with `/`, no route is recorded: the error has the
  route another integration recorded for the request (Express under a custom server), or none.
- A request that does not fail gets no `route`.

What was run in a real Next.js app, and what was not, is in [`LIMITS.md`](./LIMITS.md) section 3.
