# Pharn Node Diagnostics — Limits

What Pharn Node Diagnostics does **not** guarantee, stated plainly. Roadmap steps S0 to S7 are
implemented. These are the design's inherent limits and the known gaps in what is built. For the security design see [`THREAT-MODEL.md`](./THREAT-MODEL.md).

## 1. Cost and overhead

- **Overhead is measured, never zero.** `bench/overhead.mjs` compares agent-off with the agent
  loaded but disabled, the full agent, the agent with tracing off (`notrace`), the full agent
  writing into a pipe (`pipe`), tracing only and samplers only, on HTTP workloads
  (`trivial`, `promise`, `cpu`, `stream`, `large`, `outbound`). A nightly workflow runs it against three
  soft budgets, in `bench/lib/budget.mjs`: the full agent on `trivial` and on `outbound`, and the
  `observatory` variant (below) on `trivial`, may each cost at most 25% more CPU per request than
  agent-off. A run fails the nightly workflow
  (exit 2) only when at least two rounds ran and every round of one of them is over every agent-off
  round by more than the budget. The
  workflow is not a required check, so an exceeded budget alerts and blocks no merge or release (see
  "Budget" in [`bench/README.md`](../bench/README.md)). Numbers depend on the workload and the
  machine: run it on yours.
- **Tracing is where the per-request cost is.** Each traced request runs inside an
  `AsyncLocalStorage` context and keeps a small record until its response finishes. The samplers
  add a fixed cost per interval. The backpressure probe adds one comparison to a write that does not
  stall; a stalled write pays for three one-time listeners and two timer reads, plus a stack capture for the
  first 32 stalls of each sampling window (later ones are named by the stream's constructor).
- **An uncaught error costs one synchronous write; a request costs nothing more.** The agent's
  only error hooks are an `uncaughtExceptionMonitor` listener and one `events.errorMonitor` listener
  on each worker thread the app starts: no request, write or sample pays for them. Each uncaught
  exception, unhandled rejection or error that ends a worker thread builds one `error` line (at most
  32 frames, the stack searched only in its first 4 Mi characters, frame lines over 2048 characters skipped) and
  writes it on the main thread before returning. There is no rate limit: an app whose own
  `uncaughtException` handler keeps it running through a burst of errors pays one write per error.
  On stdout a full pipe is retried for about 100 ms (100 times, 1 ms apart), then the line is
  dropped, possibly part-written, with one `[pharn-node-diagnostics] error not recorded: ...` line on stderr.
  That bound holds where stdout is non-blocking. A Windows stdout pipe is blocking: a write there
  waits for the reader instead of failing, so if the reader has stopped reading when the app
  crashes, the exit waits until it reads again or closes the pipe, as the app's own writes to
  `process.stdout` do there.
- **A handled error costs only when `captureError` is called, and at most 10 lines a second.**
  Nothing is patched for it. A call builds one `error` line (the same bounds as above) and queues it
  in the agent's sample lane, without waiting on the output. Past 10 calls in one second a call only
  increments the `dropped.errors` counter, so an error in a hot loop costs a counter per call.
- **The Express integration adds a little to every request.** `requestMiddleware` is one more Express
  layer that creates one function and looks up the request. Measured in process on an Apple M2 laptop
  (Express 5.3.0, one route, median of 11 runs of 61 440 requests, no network), it adds about 0.5 µs
  of CPU per request on Node 24.13 and 1.6 µs on Node 22.18. Most of that is Express running one
  more layer: an empty middleware adds about 0.3 and 1.6 µs.
- **The Fastify integration adds one hook to every request.** The `onRequest` hook of `pharnNodeDiagnosticsPlugin`
  creates one function and looks up the request, as `requestMiddleware` does, and the agent calls that
  function once, when it writes the span. Measured in process on an Apple M2 laptop with other work
  running (Fastify 5.12.10, one route, no network, median of 11 runs of 5 000 000 calls), the first part
  takes about 0.014 µs of CPU on Node 24.13 and 0.017 µs on Node 22.18, the second about 0.043 and
  0.048 µs. End to end (21 rounds of 30 720 requests, about 23 to 26 µs of CPU per request), the plugin,
  an empty `onRequest` hook and no hook differ by less than the spread between rounds, about ±1 µs, so
  the whole cost is below what that run can resolve.
- **The Hono integration adds nothing to a request that succeeds.** Its handler runs only when Hono
  calls `app.onError`.
- **The NestJS integration adds nothing to a request that succeeds.** Its filter runs only when Nest
  passes it an exception.
- **What a stalled response costs, measured.** On `large` (one 256 KiB `res.write()` per request,
  so nearly every response stalls), the nightly benchmark (`gh workflow run nightly.yml`, which
  runs `node bench/overhead.mjs` with its defaults: 3 rounds of 5 s) on a GitHub `ubuntu-latest`
  runner (Node 22.18.0, 4 vCPU AMD EPYC 7763, 2026-11-24) measured 120.0 CPU µs per request for
  `none`, 118.1 for `samplers` (the probe and samplers, no tracing) and 117.7 for `notrace`: the
  probe is within noise (CPU CV up to 15% on this workload). `full` measured 138.5 (+15%) and
  `pipe` 143.4 (+20%), about what `tracing` alone costs (133.4). Before the 32-capture cap, a
  stalled response paid a stack capture each time, about 20 µs of CPU per request. To repeat it
  locally: `node bench/overhead.mjs --workloads large --variants none,full,notrace,samplers`.
- **What tracing costs, measured.** Full `bench/overhead.mjs` runs on Node 22.18.0 GitHub runners
  (4 vCPU, rps CV under 5% in 19 of 20 cells, 2026-10-18): `tracing` against `none` costs about
  10–13% more CPU per request and about 10% throughput when the server is CPU-bound (`cpu`,
  `stream`). Samplers alone stay within about 2%. On the same day's runs the tracer was cut from
  20–40% more CPU per request (trace and span ids now come from a pooled CSPRNG buffer) and from
  20–50% more RSS (buffered spans are now kept as bytes, so they no longer churn V8's old
  generation). Most of the remaining CPU cost on Node 22 is `AsyncLocalStorage` (next item). The
  budgets (first item) cover only `trivial` and `outbound` and catch a regression that multiplies the
  per-request cost, not one of a few percent; run the benchmark on your own workload.
- **What a request the app sends costs.** Inside a traced request, each HTTP request the app sends
  opens a small record and writes one span; one to a host in `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS` also gets a
  header. Outside a trace the agent looks for one and returns: about 30 ns per request sent, measured
  by calling its handlers directly on Node 24.13.1.
  On `bench/overhead.mjs`'s `outbound` workload (four requests sent per request received, all to an
  allowed host) the agent of the commit before this feature and the agent with it were measured in the
  same run, as two variants (an 8-core Apple M2 laptop with other work running, load average about 4,
  2026-12-24, median of 5 rounds, CPU µs per request received):

  | Node    | `none` | agent before   | agent with client spans | added per request sent |
  | ------- | ------ | -------------- | ----------------------- | ---------------------- |
  | 24.13.1 | 157.0  | 164.4 (+4.7%)  | 174.8 (+11.4%)          | about 2.5 µs           |
  | 22.18.0 | 234.8  | 269.4 (+14.8%) | 282.3 (+20.2%)          | about 3.5 µs           |

  Throughput fell with it: 8,030, 7,725 and 7,276 rps on Node 24.13.1, 5,903, 5,062 and 4,790 on
  Node 22.18.0. On `trivial`, where the app sends nothing, the two agents measured the same within the
  spread between rounds: 14.8 and 14.7 CPU µs per request on Node 24.13.1 (`none` 12.6), 15.1 and 15.7
  on Node 22.18.0 (`none` 12.9). A profile of the `outbound` target on Node 22.18.0 put 6% of its busy
  CPU in the client span handlers and what they call: about a fifth of that for writing ids as bytes
  and a sixth for parsing the origin of a `fetch`, which happens only with a host list or
  `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS`. To repeat the `full` against `none` part:
  `node bench/overhead.mjs --workloads trivial,outbound --variants none,full`.

- **Tracing can be switched off on its own.** `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0` keeps the samplers and the
  backpressure probe and patches nothing for tracing: no `emit` wrap, no `AsyncLocalStorage` context.
  One diagnostics-channel subscriber stays, which adds 1 to a request counter (CORE-1147). Before
  that counter was added, on `bench/overhead.mjs` (Node 24.13, an 8-core Apple M2 laptop shared with
  other work, so rps varied by 30–48% between rounds and only CPU per request is worth reading;
  median of 5 rounds, 2026-11-24), the full agent cost 18% more CPU per
  request on `trivial` and 30% on `promise`, and the agent with `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0` was within
  noise of agent-off (−5% and +4%).
- **Next to an OpenTelemetry SDK both tracers still cost.** Pharn Node Diagnostics writes no request spans then, but
  it still opens its trace context for each request, records the span and drops it at the next tick,
  because a provider can be registered at any time. Only the serializing and writing of the spans is
  saved: 3 KiB of output per benchmark cell instead of 1,356 KiB without an SDK. Measured on `bench/overhead.mjs` with
  an OpenTelemetry SDK and its HTTP instrumentation in every target (Node 24.13, an 8-core Apple M2
  laptop shared with other work, rps CV 2–11%, median of 3 rounds, 2026-12-24), the agent cost 10% more
  CPU per request than the SDK alone on `trivial` (19.8 against 18.0 µs) and 18% more on `promise` (21.4
  against 18.2 µs). That is within the budget (first item, 25% on `trivial`), so the spans are still
  recorded and dropped rather than not created. `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0` removes Pharn Node Diagnostics' own tracing
  cost: −5% on `trivial`, within noise, and +8% on `promise`. Errors then still carry the OpenTelemetry
  trace id, but lose `route`, and an error reported twice in one request is written twice. To repeat it:
  `node bench/overhead.mjs --workloads trivial,promise --variants none,full,notrace --node-arg=--require=$PWD/src/agent/fixtures/otel-sdk.cjs`.
- **Each tick serializes the interval's spans in one burst.** With at least `spanBuffer` requests
  per interval, every tick drains a full span buffer and turns each span into a JSON line on the
  event loop. Measured on the same laptop (Node 24.13, median of 200 drains, draining and
  `JSON.stringify` only, before the write): about 0.1 ms for 64 spans, 2–3 ms for the default
  1024, and 16 ms for 4096, with single ticks up to tens of milliseconds when a GC lands in them.
  A smaller `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER` shortens that burst in proportion and drops (and counts) the
  spans above it.
- **Memory: a few MiB at steady state.** The span buffer preallocates about 330 KiB for its 1024
  spans. With tracing on, heap after GC is unchanged and RSS after a minute of load matches the
  agent-off process within run-to-run noise. In short benchmark cells RSS can still read up to
  about 25% higher on `promise`: V8 grows its young generation to the same maximum either way,
  only sooner under tracing (see "Reading the tables" in [`bench/README.md`](../bench/README.md)).
- **Node 22 makes tracing more expensive.** On Node 22, `AsyncLocalStorage` is built on
  `async_hooks` promise hooks, so once tracing is on every promise in the process pays for it, and
  promise-heavy handlers can lose a large share of their throughput. When tracing stops (a config
  file turned the agent off, or it disabled itself after an output error) Pharn Node Diagnostics disables its
  storage and no longer keeps those hooks on; with `PHARN_NODE_DIAGNOSTICS_ENABLED=false` or `PHARN_NODE_DIAGNOSTICS_OUTPUT=none`
  it never turns them on. Node 22's `--experimental-async-context-frame` flag switches to the
  implementation Node 24 uses by default. Compare on your workload with
  `node bench/overhead.mjs --workloads promise --node-arg=--experimental-async-context-frame`.
- **The default output shares your stdout.** With no configuration the agent writes about 450 bytes
  per sample (one per second; V8 heap space statistics are not on the line, call
  `sampleHeapSpaces()` for them) plus one line per traced request to the process's stdout, interleaved
  with your own output. Set `PHARN_NODE_DIAGNOSTICS_OUTPUT` to a file path, or to `none`, if that matters. The
  collector tolerates that output: `createNdjsonDecoder` and the collector skip and count lines and
  records that are not agent data. What remains: an app line that has the agent's sample keys, or
  `type: "span"` with every field of the agent's span shape, is taken as agent data; a malformed
  agent record (including a `type: "span"` line without that shape) is dropped (counted, not
  aggregated); and a line longer than `maxLineBytes` is dropped.
- **Heap snapshots pause the process.** Taking one blocks the event loop and can need as much memory
  again as the heap holds. On a large heap in a memory-constrained container, that can end in an OOM
  kill. Snapshots are opt-in and manual for this reason.
- **`sampleAllocations` holds the process open while it samples.** Its wait for `durationMs` is a
  timer that is not `unref()`ed, so a process that would otherwise exit stays up until sampling
  ends, for the whole `durationMs` (which may be up to about 24.8 days).
- **Analysis in Worker Threads is isolated from the event loop, not free.** Workers use CPU and memory
  of the same machine and can still slow the host through contention. Each analyzer worker may use
  up to its `resourceLimits` (default 512 MiB old generation, 64 MiB young generation).
- **The observatory entry keeps one worker thread for the life of the process.** It has the same
  `resourceLimits`, takes memory of its own (about 25 MiB of RSS more than the agent alone in an
  idle app and about 35 MiB more under load, on Node 24 and macOS) and shares the
  machine's CPU. Your app's event loop pays for the agent, as in every mode, and for handing over a
  batch of lines, usually one a second. The benchmark's `observatory` variant measures it
  ([`bench/README.md`](../bench/README.md)).
  On an Apple M2 with Node 24.13.1, in the rounds no other work disturbed, it cost between 3% less and
  22% more CPU per request than agent-off (median +3% over 15-second cells, each with one send), against
  +2% to +20% for the full agent: within the budget, and not told apart from the full agent there.
  The thread reads a built file or source map of at most 8 MiB (`DEFAULT_MAX_IN_PROCESS_MAP_BYTES`;
  `pharn-node-diagnostics serve` reads up to 32 MiB); a larger one leaves its frames unmapped.

## 2. In-process, so shared fate

- **If the host dies, Pharn Node Diagnostics dies with it,** and so does the in-memory data. The ring buffer is lost
  on a crash or restart unless opt-in disk persistence is on, and persistence keeps only recent
  windows, not history: at most `maxBytes`, and about half of it after each compaction.
  `pharn-node-diagnostics serve` persists only with `--persist <file>` (or `PHARN_NODE_DIAGNOSTICS_PERSIST`), at most 16 MiB;
  without it, a restart forgets the previous commit, so the "new since this commit" alert and the
  runtime regression report have nothing to compare with until a second commit runs under the same
  process.
- **Older windows on the dashboard go back only as far as the file.** A compaction rewrites the file
  from the collector's last `capacity` windows (300 in `pharn-node-diagnostics serve`), so right after one, "Load
  older windows" can find nothing older than what the page already shows. They are asked for by start
  time, so after a restart within one window, or a step back of the monitored clock, windows that lie
  earlier in the file but start at or after the oldest one shown are never offered. They stay in the
  file.
- **A picked range is a summary of windows, not of samples.** Its p99 is the highest window p99, not
  a true percentile of the range, and its call sites are merged from each window's top 5, so a site
  that never made a window's top 5 is missing. Its GC counts by kind add up only the windows that
  carry them, so a range that reaches into windows written by 0.4.x or earlier can show fewer than
  its collections. The Errors, Alerts and Deoptimizations lists do not follow the picked range, and
  loading older windows adds nothing to them.
- **Persistence failures are counted and reported, not fatal.** A file that cannot be read,
  appended to or compacted (a missing grant, a full disk) costs persisted windows only: each
  failure is counted in `collector.persistence.failed`, the first of each run of consecutive
  failures is reported as one `PharnNodeDiagnosticsPersistenceWarning` process warning, and the windows, alerts
  and `consume()` carry on. When compaction keeps failing, nothing more is appended, so the file
  stays within `maxBytes`.
- **With the observatory entry, how the process ends decides what is still sent.** After an uncaught
  error, on `process.exit()` and when nothing is left to do, the exit waits up to 2 seconds for the
  errors and request counts of the last 10-second interval; what cannot be sent by then is lost, and
  one line on stderr says so. A crash while the app starts can miss that limit on a very slow machine.
  - `SIGKILL`, running out of memory, and `SIGTERM` or `SIGINT` without a handler end the process at
    once: that interval is lost. Handle the signal and await `close()`.
  - An error passed to `captureError` in the same tick as `process.exit()` is lost, without a line.
    Await `close()` first.
  - Requests after the last sample (one a second by default) are not counted.
  - `[pharn-node-diagnostics]` lines go to `process.stderr`, like the agent's own. When stderr is a pipe whose reader
    is gone, such a line fails as the app's own writes there do: an uncaught `EPIPE` ends the process.
- **Data is dropped, not queued without limit.** The agent's sample and span output lanes each
  hold `queueBound` lines (default 1024) and drop the oldest; the span buffer holds `spanBuffer`
  spans between ticks (`PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER`, default 1024; `0` records none). Above that many
  requests, received and sent, per sampling interval, spans are dropped: at most `spanBuffer` span
  lines are written per interval. Every sample
  line carries cumulative `dropped: { samples, spans }` counters; each collector window keeps those
  of its last sample as `dropped`, the dashboard header shows them when either is above 0, and
  `pharn-node-diagnostics serve` prints them on its `counts:` line (`agent.droppedSamples`, `agent.droppedSpans`).
  The collector's persistence queue holds `persist.maxQueueSize` windows
  (default 1024) and drops the oldest when the disk falls behind, counted in
  `collector.persistence.dropped`; `pharn-node-diagnostics serve --persist` prints it (and
  `collector.persistence.failed`) on its `counts:` line as `collector.persistDropped` and
  `collector.persistFailed`, and the dashboard does not show it yet.
  `close()` stops accepting windows, then waits for the queued appends with no time limit, so a
  disk that never completes an append stalls it.
- **The OTLP `metadata` profile is forced only by what the exporter can see.** That is an endpoint on
  `pharn.dev`, `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` or `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY` in its process's environment, or a key
  passed to `createPharnExporter`, `createPharnContentExporter`, `createPharnSender`, `reportNextError`,
  `reportError` or `wrapHandler` in that process. It looks
  when it is created and each time it encodes a batch, and a key once seen counts until the process
  ends. A pharn.dev key passed only in `headers`, with a proxy or a custom domain as the endpoint, is
  not recognized: set `profile: 'metadata'`. Set it too when only the options of
  `reportNextError`, `reportError` or `wrapHandler` hold the key, which are seen from the first request
  they start, or when the key is in another thread: a worker
  thread does not see a key the main thread's code was given, nor the reverse. A batch encoded before
  the key was seen keeps its profile, its retries included. A key applies to every OTLP exporter in the
  process, so one that sends to another backend also loses `url.path`, `host.name` and `process.pid`.
- **The OTLP `metadata` profile hides `serviceInstanceId`, it does not make it secret.** A value that
  is not a UUID of version 4, 5, 7 or 8 is sent as a UUID made from its SHA-256 (versions 1 and 6 can
  hold the machine's MAC address), and someone who guesses the value (host names often follow a
  pattern) can confirm it. A random UUID, the default, cannot be guessed. The profile does not check
  `service.name`, from code or the environment. It leaves out a `service.version` that looks like a
  random token and is not a commit, so `1.4.2+<40-character sha>` is not sent.
- **The OTLP `metadata` profile catches a secret in a route template only when it looks like one.** The
  README lists [what is left out](../README.md#what-each-profile-sends). A name, a short id or a
  word-like secret in a route your code declares, or builds from request text, is sent. So are about
  17 % of random tokens of 20 letters and digits and 3 % of those of 32: the ones with digits in fewer
  than two places. A harmless route that looks private (`/a b`, `/i18n-export-to-s3-bucket`) loses its
  template: its spans are named by the method alone.
- **OTLP export can deliver a batch twice.** A batch is sent again (`retries`, default 2, waits
  from `backoffMs`, default 1000, doubled, with jitter; `Retry-After` replaces the wait) after a
  429, 502, 503 or 504, a network error or a timeout. A timeout, a 502 or a 504 does not say the
  endpoint did not store the batch, so a retry can deliver it twice, and a metric sent with delta
  temporality is then counted twice. `retries: 0` restores at-most-once. No other status is
  retried, a redirect never is, and a `Retry-After` longer than `timeoutMs` fails the batch at
  once. A batch still failing after its last attempt counts its items in `failedItems` and they
  are gone. A 2xx answer with a populated `partialSuccess` is never retried: it counts in
  `partialBatches` and `rejectedItems`, not in `exportedItems`, and the accepted part of such a
  batch is not counted anywhere. A failed batch or a partial success is reported through
  `onError` (or a process warning) once, with no throttle, so an endpoint that stays down produces
  one report per batch; drops, by contrast, are aggregated into at most one report per second.
- **OTLP from `pharn-node-diagnostics serve`** is HTTP with JSON only: a gRPC endpoint (usually port 4317) fails. The
  variables for one signal, `OTEL_EXPORTER_OTLP_PROTOCOL` and `OTEL_EXPORTER_OTLP_TIMEOUT` are not read.
  `OTEL_EXPORTER_OTLP_ENDPOINT` in its environment is enough to turn it on, so one set for the app makes
  `pharn-node-diagnostics serve` export too, with request paths, the host name and the pid unless a pharn.dev key is set
  or the endpoint is on pharn.dev. A value there that is not an `http:` or `https:` URL
  (`collector:4317`), or a header list in `OTEL_EXPORTER_OTLP_HEADERS` that cannot be parsed, stops it
  with exit code 2. When the app runs an OpenTelemetry SDK, the agent writes no request spans (section 3),
  so no traces are exported, only the `pharn_node_diagnostics.*` metrics, on top of the SDK's. With
  `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1` a request that the SDK traces is in the backend twice, as two server spans,
  under the same `service.name` when `OTEL_SERVICE_NAME` is set for both. They share a trace id only when
  the request came with a `traceparent` header, or when an error was reported, `currentTraceId()` was
  called or the app sent an HTTP request while it ran. An empty `OTEL_EXPORTER_OTLP_ENDPOINT=` for
  `pharn-node-diagnostics serve` keeps the export off.
  The headers go to whichever endpoint is used, also one given with `--otlp-endpoint`.
  A replayed capture is sent with its old timestamps, and again on each replay; one with more windows or
  spans than the queue holds (2048 of each) can lose the oldest ones. At shutdown `pharn-node-diagnostics serve` tries
  for 2 seconds to send what is left. `otlp.dropped` adds up windows and spans that were not delivered
  and the data points or spans the endpoint rejected in a batch it accepted in part; one window holds
  many data points. The accepted part of such a batch is in neither counter. Only the first failure of a
  streak is printed, per signal; the counter has the rest.
- **When the stdout reader goes away, the first failed write is absorbed.** With output on stdout
  (the default), the agent needs an `error` listener on `process.stdout` while it runs. When the
  reader closes (`pharn-node-diagnostics serve` exits, or `| head` has read enough), the next write fails with
  `EPIPE` and that listener takes it, even when the write is the app's own: the agent prints
  `[pharn-node-diagnostics] agent disabled: write EPIPE` once on stderr and stays off until the app restarts, and
  the app ends on its next write to stdout, as it does without the agent. Once the agent is off it
  leaves no `error` listener on `process.stdout` and does not end it. An app that never writes to
  stdout keeps running. Set `PHARN_NODE_DIAGNOSTICS_OUTPUT` to a file if the app's stdout reader may go away and
  its first write must not be lost. On Windows with stdout a pipe the agent writes fd 1 through its
  own writer, not `process.stdout`, so it adds no listeners there.
- **Windows and spans are for one process per stream; errors and request counts are for all.** When
  several agents write to one stream (a `node:cluster` app, or an app that forks children, where
  every child inherits `--import` and stdout), each `collector.consume()` run follows the first `pid`
  it sees on any line. Errors are kept from every process, each on the commit its own process named,
  and so are the request counts, so errors per request compares the same processes. Samples
  and request spans from every other process are skipped, counted in `collector.ignored` with
  the reason `other-process`, and passed to `onIgnored`. One process warning says how many other
  processes the run skipped, but only when the run ends: when the input ends or `pharn-node-diagnostics serve` is
  stopped. To choose the process, enable the agent only there: load it in the primary, or set
  `PHARN_NODE_DIAGNOSTICS_ENABLED=false` in the environment of the processes you do not want to see. Then their
  errors and requests are not seen either. The runtime figures, the waterfall, the request time per
  route (section 10) and the OTLP metrics and traces show the followed process only. In a
  `node:cluster` app the primary usually writes first and serves no HTTP, so no span is kept. Until the
  warning comes, the sign is a waterfall that stays empty (`No requests yet`) while the app serves
  requests. To see one worker's, enable the agent only there, by starting the app with
  `PHARN_NODE_DIAGNOSTICS_ENABLED=false` and forking that worker with `cluster.fork({ PHARN_NODE_DIAGNOSTICS_ENABLED: 'true' })`.
  A process restarted on the same stream (`node --watch`) has a new `pid`, so its samples and spans are skipped too. Samples and
  spans without a `pid` (an older agent) are never skipped for their process. One window series per
  process is not built yet.
  - An error goes into the followed process's open window, whatever process wrote it, and a window
    closes only on that process's samples. Once it has ended, the open window closes only when the
    input ends: until then the dashboard does not list later errors. `error` listeners and pharn.dev
    still get each one as it arrives.
  - The collector remembers the commit and the request count of 1024 processes besides the followed
    one. Past that it forgets the one it heard from least recently; if that one writes again, its
    errors carry no commit and its requests count from its next sample.
  - Processes that share one pipe can cut into each other's lines when the pipe is full. A cut line is
    skipped and counted in the decoder's `invalid`.
- **Event loop lag is observed by the loop itself.** A loop blocked completely cannot report
  until it resumes, so the longest stalls are reported late, with their full length. Reading the
  histogram resets it, and the reset also clears the timestamp its 10 ms timer measures from, so
  at an interval above 20 ms the agent does not read in the tick: it reads once that timer has
  recorded after the tick, or after a stall that made the read late, checking every 20 ms for at
  most 200 ms. This waits on the timer itself, so it holds with Windows' coarse (about 15.6 ms)
  timers too. A stall that begins between a read and the histogram's next timer (up to 10 ms, about
  16 ms on Windows) is still not recorded, nor is a stall under 20 ms that begins after the
  histogram recorded and before the read.
- **A window appears when the next sample arrives, so the figures are one window behind.** The
  collector has no clock: a window closes only when a sample from a later window arrives (or the
  input ends). Each dashboard card shows the end time of the window on display. A frozen app (a
  loop blocked for good, a stopped process) sends no samples, so no window closes; the dashboard
  then shows the status `stale: no data for N s` after `max(3 × window length, 5 s)` without a
  window. While the stream is disconnected it shows `reconnecting` instead.
- **Event loop figures are delay beyond the timer interval.** The histogram samples on a 10 ms timer
  and records the whole interval on every tick, so the agent subtracts 10 ms from min, max, mean, p50
  and p99 and clamps at 0. An idle loop therefore reads close to 0, not exactly 0: the remainder is
  real timer and scheduling overhead. Delays shorter than the interval are not resolved, and the
  subtracted amount is the fixed 10 ms timer interval, not a measured idle baseline. On Windows, an idle
  loop reads a few milliseconds (about 5 ms on CI runners) rather than close to 0, because Windows
  timers are coarser.
- **Pharn Node Diagnostics cannot protect itself from the host.** Code running in the same process can read or alter
  Pharn Node Diagnostics' data. It is a diagnostic tool, not a tamper-evident audit log.

## 3. What the data can and cannot tell you

- **Only HTTP requests are traced.** Requests to `node:http` and `node:https` servers get a trace id
  and a span, and so do the HTTP/1.1 requests the app sends while it serves one (next items). HTTP/2
  servers, database calls and queue consumers get no span of their own; work they do inside a traced
  request sees that request's trace id. A received request that
  closes before its response finishes (the client disconnects, the response is destroyed or times
  out) still gets a span, marked `aborted: true`, with the status code if a head was sent (else
  `0`) and the time until the close.
- **Trace context can be lost.** `AsyncLocalStorage` propagates through promises and most callbacks,
  but not across every native addon, connection pool or queue, and not across processes. Spans can
  be missing or attached to the wrong request. Worker Threads need explicit propagation.
- **A trace crosses services only where you allow it.** A valid incoming W3C `traceparent` is continued:
  the request's span takes its trace-id as `traceId` and its parent-id as `parentSpanId` (both
  lowercased), and OTLP export sends that parent. Its trace-flags and any `tracestate` are not kept. A request with no
  valid header starts a fresh trace and its span has no `parentSpanId`. A request the app sends carries a
  `traceparent` only to the hosts in `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS` (none by default). Its trace flag is
  always `01` (sampled), whatever the incoming one said, and no `tracestate` is sent: Pharn Node Diagnostics keeps
  every span it has room for, so a service further on that samples by its parent records each of these
  traces, also one the caller had not sampled. The redirects that
  `fetch` follows are requests of their own, each checked against the list.
  - An entry is compared with the host as the app named it, lowercased: no wildcard, no port, and a
    trailing dot (`api.internal.`) is another name. `fetch` writes an IPv4 address in its usual form
    before it is compared (`0177.0.0.1` is `127.0.0.1`); `http.request` does not.
  - An IPv6 address is listed in brackets, in its shortest form (`[fd00::7]`); any other spelling in
    the list is a config error. `http.request({ host })` with a longer spelling of a listed address
    gets no header.
  - A request whose path is a whole URL goes to a forward proxy, which passes its headers on. The host
    in that URL is the one compared, not the proxy's, and a plain HTTP proxy on the way sees the header.
  - A listed name is trusted whatever address it resolves to.
- **What the span of a request the app sends covers** (CORE-1134).
  - Its duration ends at the response headers. The time to read the body is not in it, and a connection
    that breaks after the headers does not mark it `aborted`.
  - It covers `node:http`, `node:https`, `fetch` and `undici`. `node:http2` and gRPC get no span and no
    header, and neither does a request answered with `101 Switching Protocols` (a WebSocket), or a
    `CONNECT` sent with `node:http`, get a span.
  - `http.request` with its headers given as an array, or with `expect: 100-continue`, has sent them
    before Pharn Node Diagnostics sees the request: it gets a span and no `traceparent`.
  - It needs a trace. A call made outside a request and outside `runWithTrace` (at start, on a timer set
    there) gets neither a span nor a header, and with `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0` no call does.
  - A call inside `runWithTrace`, or the first call of a request made after its response was finished, has
    the trace id and no parent, because no span is left to name. A parent that the span buffer dropped,
    or that was in flight when the process ended, is named and missing.
  - An `undici` pool that is out of connections starts a waiting request when another one finishes, which
    can be in that other request's context: its span and header can then name the wrong trace.
  - These spans share the span buffer with those of the requests received. An app that makes ten calls per
    request writes eleven spans for each: raise `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER` and `PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND` when
    `dropped.spans` grows.
  - With `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1` the host is recorded as the app named it, an IPv6 address without
    brackets. For a request to a forward proxy it is the host in the URL, and no path is recorded.
  - What Pharn Node Diagnostics itself sends from inside a request, such as `reportError` to pharn.dev, is one too: one
    span per send, and a header only when its host is listed. `pharn-node-diagnostics serve` and the observatory send
    from outside any request, so theirs get neither.
- **An OpenTelemetry SDK is detected by its registered tracer provider, nothing more** (CORE-1133).
  Pharn Node Diagnostics looks for the global that `@opentelemetry/api` 1.x sets when a tracer provider is
  registered. Then it writes no request spans, whatever that provider does with requests, and prints one
  `[pharn-node-diagnostics] warning:` line on stderr the first time it skips any. `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1` keeps
  Pharn Node Diagnostics' spans.
  - A provider does not prove that HTTP is traced. When another tool registered it (an error tracker
    built on OpenTelemetry, for example), when the SDK has only manual spans, and for requests that the
    HTTP instrumentation is told to ignore or the SDK's sampler drops, you get no request span from
    either side. An error outside any OpenTelemetry span carries Pharn Node Diagnostics' own trace id.
  - An SDK that was shut down still counts, because its provider stays registered.
  - The id of a span the SDK did not sample is a valid trace id that your backend does not have.
  - When the SDK registers while the app is serving, the requests in flight, and those that finished
    since the last tick, get no span from either side. An error of a request in flight keeps Pharn Node Diagnostics'
    own trace id.
  - An error that a framework integration reports from another request's async context keeps Pharn Node Diagnostics'
    own trace id, because the active span there is the other request's.
  - An error passed to `next(err)` by work that runs outside any request, in an OpenTelemetry span of its
    own (a batch job on a timer, for example), carries that span's trace id. With
    `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1` so does the request's span. Pharn Node Diagnostics cannot tell the job's span from the
    request's.
- **Backpressure hotspots are inferred from `write()` returning `false`.** The probe wraps `write`
  on the `Writable`, `Duplex` and `http.OutgoingMessage` prototypes, which covers `Writable`
  subclasses, `fs.WriteStream`, `Duplex`, `Transform`, `PassThrough`, `net.Socket`,
  `tls.TLSSocket`, `http.ServerResponse` and `http.ClientRequest`. A socket stall inside
  `res.write()` is counted once, on the response. Writes Node makes internally (such as the data
  passed to `res.end(data)`) show up as socket stalls. A stall lasts from the `write()` that
  returned `false` until whichever comes first: `drain`, `finish` (the stream was ended, so no
  `drain` follows, as with `res.write(big); res.end()`) or `close` (the stream was destroyed, for
  example by a client that disconnected). A stream class that overrides `write` without calling
  the prototype's is not seen. Hotspots point to where to look, not to a proven root cause.
- **With output on stdout, the app's own stdout stalls are not reported.** The probe ignores the
  agent's export destination, so the agent never reports its own writes. With output on stdout
  (the default) that destination is `process.stdout`, so the app's writes to stdout are ignored
  too, and a stalled stdout reader never shows up as a hotspot. Set `PHARN_NODE_DIAGNOSTICS_OUTPUT` to a file to
  see them.
- **The commit is what a variable says, not what runs.** The agent records the commit from
  `PHARN_NODE_DIAGNOSTICS_COMMIT`, the revision in `OTEL_RESOURCE_ATTRIBUTES` or a platform variable
  (`VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`, `RAILWAY_GIT_COMMIT_SHA`, `HEROKU_BUILD_COMMIT`,
  `HEROKU_SLUG_COMMIT`) and checks only that it is 7 to 40 hexadecimal characters. It never runs
  `git` and never reads `.git`. A wrong variable (a stale `PHARN_NODE_DIAGNOSTICS_COMMIT` baked into an image, a
  value copied from another app) gives a wrong commit, and Pharn Node Diagnostics cannot tell. Only the first one
  set is used: a `PHARN_NODE_DIAGNOSTICS_COMMIT` or a platform variable that is not a commit is ignored and counted
  (`commitIgnored` in the header line), and nothing is used in its place. A revision in
  `OTEL_RESOURCE_ATTRIBUTES` that is not a commit (`HEAD`, `123`, a 64-character id) is passed over
  without a warning when a platform variable is set, and ignored and counted when none is. The
  commit travels in one header line, written before the process's samples: a collector
  that starts reading partway through the output (a rotated `<file>.1`, a `tail` of a running
  app's log) never sees it: its windows and spans carry no commit, and a version 2 pharn.dev body names no Node.js
  version. An OTLP request carries
  `vcs.ref.head.revision` only when all of its windows (or spans) name the same commit.
- **Windows are aggregates.** Percentiles over a time window hide what happened inside it, and
  counters use integer math, so very small or very large values are bounded by the unit chosen.
  A window's event-loop `max`, `p99`, `p50` and `min` are each the largest of its samples' values.
  So `p99` and `p50` are not percentiles over the window, and `min` is not the smallest delay in it
  and can exceed `mean`, which is the mean of the samples' means, rounded down. `gc.kinds` adds up
  the samples' counts by kind (`minor`, `major`, `incremental`, `weakcb`) and can total less than
  `gc.count`: a collection of a kind the agent does not know counts only there. A window restored
  from a file written by 0.4.x or earlier has no `eventLoop.min`, `eventLoop.p50` or `gc.kinds`:
  alert rules read them as 0, the OTLP export sends no data point for them, and the dashboard hides
  the counts by kind.
- **Windows follow sample timestamps, not the collector's clock.** A sample whose `timestamp` is
  not a safe integer, or is more than 24 hours ahead of the collector's `Date.now()`, is
  `malformed` and counted in `collector.ignored`; past timestamps are accepted, so an old capture
  replays unchanged. A sample up to 60 windows older than the open window is counted in that
  window's `late` and dropped. A sample more than 60 windows older (a host clock stepped back by
  NTP or a VM resume) restarts aggregation: the open window is emitted and a new one starts at the
  sample's time, so window `start` values are then not monotonic.
- **Alerts have no hysteresis.** A rule fires after `forWindows` adjacent breaching windows (a
  window whose `start` is not the previous window's `end` restarts the count) and resolves on the
  first window that does not breach. A metric hovering at its threshold therefore alternates
  `firing` and `resolved`, and each one is a sink delivery (a webhook `POST`). A rule's state lives
  in its collector, so it carries over from one `consume()` run to the next.
- **Your own rules (`pharn-node-diagnostics serve --rules`, the collector's `rules`) see the recent past only.**
  - A rule gets the newest 300 windows closed since the start (five minutes at the default window
    length), or the collector's `capacity` if smaller. Windows restored by `--persist` are left out,
    so a restart does not raise old incidents again.
  - Rules never hold back the windows. When they are slower than the input, a run covers all the
    windows closed since the last one, and past 300 the oldest are never seen: they are counted in
    `collector.ruleSkippedWindows`. Replaying a long file is the usual case.
  - A rule has one alert state. While it keeps reporting new windows it raises nothing more, so
    split a rule that looks for two problems into two.
  - New findings are told apart by `windowStart` alone. Set it to the newest window the condition
    covers; a finding that keeps naming an old window reads as nothing new, and the alert resolves
    while the problem goes on.
  - After the monitored clock steps back, new windows can repeat a `windowStart` that the rule's last
    run already reported. A finding about one reads as nothing new.
  - A replay can end on `firing`: no window closes after the last one to resolve it.
  - A window lists up to 10 errors with their frames. In an error storm with long messages and paths,
    300 such windows can pass the sandbox's 64 MB; the rule then fails, and is off after 3 in a row.
  - A rule that fails 3 times in a row is off until a restart. If its alert was firing, it is never
    resolved.
  - Closing waits for the rule in flight only, and starts no other: about 2 seconds at most for a run
    that has started. `pharn-node-diagnostics serve` cuts a rule whose sandbox is still starting after 3 seconds, and
    that run counts as failed; `collector.close()` in your own code waits for it. Windows no rule has
    seen by then are counted as skipped.
- **"New since this commit" is what one collector saw.** The alert compares the current commit's
  error signatures with the previous commit's, as this collector saw them. The commit is the followed
  process's (section 2). Errors and requests of every process on that commit count, so the workers of
  a cluster count for a primary that serves no HTTP. Those on another commit do not: in a rolling
  restart nothing is raised for the new commit while the followed process still runs the old one. The
  alert is raised when a window closes, so never after the followed process has ended, except for the
  last window, when the input ends. Whether
  another instance of the service raised the error on the old commit only the receiver knows
  (pharn.dev sees every instance's per-commit counts; nothing new is sent to it). Its memory holds
  two commits: an error seen two commits ago, not on the previous one, fires again, and so does one
  that returns after a rollback and a redeploy. Without `persist` a restart forgets both commits:
  the first commit after it is a baseline that raises nothing, and an alert after that says
  `memory: "since-start"`. With `persist`, memory after a restart is only what
  the window file still holds: the first 10 errors of each window it kept, within `maxBytes` and the
  collector's `capacity`, so an error the file lost reads as new; and an alert still waiting for its
  100 requests when the collector stopped is not raised after the restart. Processes on
  different commits, each on its own stream into one collector, read as commit changes. Each commit
  remembers at most 1000 signatures; one past that is not remembered and never fires.
- **GC and deoptimization detail depend on Node and V8.** GC data comes from `PerformanceObserver`
  `gc` entries, whose detail varies by Node version. Deoptimization support is a parser for
  `node --trace-deopt` output: `pharn-node-diagnostics serve` (or `createNdjsonDecoder({ deopts: true })`) reads the
  lines when the app runs with that flag; Pharn Node Diagnostics never sets it. The text format can
  change between V8 versions. Pharn Node Diagnostics targets the Node versions in `package.json`'s `engines` field
  and may report less on others. If you call `createDeoptParser` yourself, it keeps the newest
  `maxEvents` events, but `counts()` keeps one entry per distinct function name it has seen, with no
  cap: its memory grows with the number of different functions in the output fed to it (each name at
  most one line of `maxLineLength`).
- **A window's `deopts` is a short list, not a profile.**
  - Each window keeps the top 5 functions of at most 64 tracked, with names and reasons cut to 256
    characters. Every bailout line is in `count`. `dropped` is how many were credited to no function:
    64 names were already tracked, or the line was unreadable or over 16,384 characters. With
    `dropped` above 0 the top 5 may miss a function.
  - Only bailouts count: V8 leaving optimized code while it runs. When V8 discards the optimized
    code of a function that is not running, it prints a `[marking dependent code` line and no
    bailout. Pharn Node Diagnostics does not count that line, so such a function can be missing from the list.
  - The lines carry no time and no pid. A deopt counts in the next window to close, and every
    process and worker thread that writes to the stream is included. Input with no sample or error
    line has no window, so its deopts count only in `decoder.invalid`. A line over `maxLineBytes`
    counts only in `decoder.oversized`.
  - Functions are grouped by name: unnamed ones share `(anonymous)`, there is no file or line, and
    Node's own functions appear.
  - Not every bailout is a problem. "prepare for on stack replacement (OSR)" and, on Node 24, "exit
    from OSR'd inner loop" are normal: V8 switches code in the middle of a long loop. They can
    repeat often enough to fill the top 5 and push other functions out of it.
  - Use the flag to investigate, not all the time. V8 prints each line on the thread that
    deoptimized, a cost Pharn Node Diagnostics has not measured, and those lines can destroy agent lines. V8 prints
    one headline in several writes, so a worker thread or another process on the same stdout can
    break a line even when the reader is fast: with two worker threads deoptimizing constantly, 18
    to 87 of 3,000 JSON lines were lost (Node 22.18 and 24.13). With one thread it takes a reader
    that stalls until the pipe is full (measured on macOS only): V8 then loses part of its output,
    and a line cut this way swallows the line after it. Any agent line can be lost, `error` lines
    included, and it then counts only in `decoder.invalid`.
- **Heap-snapshot analysis has caps.** Files over `maxSnapshotBytes` (default 256 MiB) are refused
  before reading. The streaming parser needs the top-level keys in V8's order (`snapshot`, `nodes`,
  `strings`), keeps at most 262 144 distinct object names, and truncates names over 1 KiB.
  The cap and the task timeout are paired: unless `timeoutMs` is passed or the pool was made with
  `taskTimeoutMs`, the analysis timeout is `max(30 s, size / 20 MB/s)` (see `heapSnapshotTimeoutMs`),
  summed over both files for a diff. A pool not made by `createHeapSnapshotPool` keeps its own
  timeout, and a file that grows after the size check is not re-measured.
  Source files and maps over `maxFileBytes` (default 64 MiB) are not symbolized.

- **Uncaught errors: what the line can and cannot say.** The `error` line records an exception
  or rejection nobody handled; a caught error is recorded only when the application passes it to
  `captureError` (origin `handled`). Its frames are what the stack string
  says, unsymbolized (compiled file, line and column; a collector can map them, see below), and
  frames without a source position (`native`, `<anonymous>`, `index 0`) are left out; a message that contains frame-shaped lines is
  read as frames. A throw at the top level of an ES module reaches the agent as `rejection`: Node
  evaluates the module as a promise. The line is written before the process exits except in three
  cases: before the config file is read, an error goes to the output the environment names or
  stdout, and is not recorded at all when a config file exists or `PHARN_NODE_DIAGNOSTICS_CONFIG` is set (that
  file may name another output); on stdout through `process.stdout` (Linux, macOS, a Windows
  console), when Node still holds queued bytes for it (a slow reader let the pipe fill), the line is
  queued behind them and lost if the process exits first: those bytes, the app's own output among
  them, may end in a line libuv has half written, and a direct write would cut into it; and when
  the agent is disabled. On a Windows stdout pipe the agent's own writer does not hold the line back:
  while a sample or span line is in flight there (a thread-pool `fs.write`, which CORE-549's sample
  timing makes likely at the moment an app's timer throws), the error line is written at once and
  lands whole before or after it, since Windows runs writes on that pipe one at a time; lines still
  queued behind the one in flight follow if the process lives on and are lost if it exits. Only
  after a short write left a line part-written, which a blocking Windows pipe does not do, is the
  error line queued behind it. `error-monitor.queued.test.ts` checks both on every OS with a file
  descriptor in place of the pipe. A collector window counts every
  error line it receives but lists only the first 10, with at most 10 frames each and strings cut to
  512 characters. An error goes to the window that is open when it arrives, so a crash lands in the
  window of the last samples, not the window its timestamp falls in. The error line is written at once and the header line
  is queued, so an error that comes before the header reaches the output (one thrown before the
  agent has read its config, or a crash before the first queued line is written) carries no commit, and
  a version 2 pharn.dev body with only such errors names no Node.js version. With no commit
  set the header line waits for the process's first sample, span or handled error, so a crash in the
  first interval (1 s by default) is usually such an error.
- **Errors of worker threads: what the main thread sees.** No agent runs in a worker thread. When an
  error ends one, the main thread's agent writes one `error` line with the worker's frames, whether or
  not the app listens for the worker's `error` event.
  - Node rebuilds the error on the main thread as its nearest built-in class: a `PaymentError` that
    extends `TypeError` reads `TypeError`, and an `AggregateError` reads `Error`.
  - The origin is `uncaught`, also for a rejection nobody handled inside the worker.
  - A worker that runs out of memory gives an `ERR_WORKER_OUT_OF_MEMORY` line with Node's own frames
    only.
  - The `traceId` is that of the request that started the worker, not of the one it was working for.
  - An error the worker handles itself is not seen, nor one in a worker that another worker started, or
    that was started before the agent.
  - The agent's listener on a worker is on `events.errorMonitor`. `worker.listenerCount('error')` is
    unchanged. `worker.eventNames()` and `worker.listenerCount(events.errorMonitor)` show it.
  - An app that calls `worker.removeAllListeners()` removes the agent's listener too. That worker's
    error is then recorded only when no `error` listener is left on it.
  - An app that passes the worker's error to `captureError` gets a second line, with origin `handled`.
    So does one whose `error` listener throws on a value that is not an object (`throw 'text'`), with
    origin `uncaught`.
- **Causes: class names only.** `causes` names the classes of at most 3 errors behind an error, never
  their messages or frames. Only the first error of an `AggregateError` is followed. A cause does not
  change an error's signature, and is not sent to pharn.dev.
- **A frame names its source file and line only when the maps and the layout match.** The agent
  writes built positions; a collector given a repository root (`pharn-node-diagnostics serve --repo-root`, or
  `symbolizeErrorFrames` with `createErrorFrameSymbolizer`) maps each frame on a Worker Thread. For
  a frame to name the right repository path and source line, it needs:
  - **source maps deployed next to the code**: the built file's last `//# sourceMappingURL=`
    comment names an inline map or a `.map` file inside the root, as `tsc --sourceMap` and Next.js
    server builds write them. A standalone or serverless bundle that leaves the maps out reports
    unmapped frames (for Next.js, section 8 says how to ship them);
  - **the same repository layout as the commit**: the root is the checkout the app was built from,
    with the built files at the paths the frames name (the collector reads them from its own disk,
    so it runs on the same host or a copy of the same tree), and the map's `sources` resolve, as
    relative paths or `file:` URLs, to files inside the root. A `webpack://` or other non-file
    source is not mapped.

  A frame that cannot be mapped keeps its built position and is marked `unmapped: true`: no map, a
  malformed map (only that file's frames), a built file or map over the 32 MiB cap
  (`DEFAULT_MAX_ERROR_MAP_BYTES`), a file or map outside the root, or a map whose source resolves
  outside the root (refused). A plain JavaScript app with no build step has no maps, so its frames
  are `unmapped` too although their lines are right. A frame outside the root, under
  `node_modules`, or in Node itself (`node:internal/...`) is `inApp: false` and carries no `path`;
  only an in-app frame carries a repository-relative `path`. When the worker fails (a crash, a
  timeout) or more than 32 errors are waiting, the error is kept with the frames the agent wrote,
  without `inApp`, and counted (`collector.symbolization.failed` or `.skipped`). Symbolization runs
  off the stream, so an error lands in the window open when its frames come back, which can be a
  later one than its arrival. Persisted windows keep the fields; nothing re-symbolizes a window
  restored from disk.

- **Handled errors: what `captureError` can and cannot record.** It records only what the
  application hands it, from where its framework catches errors; Pharn Node Diagnostics finds no caught error by
  itself. A call is not recorded while the agent is not running, which includes the first
  milliseconds after the import, before the agent has read its config and opened its output. Past
  the cap of 10 lines in a one-second window (which opens at the first call after the previous one
  ended) errors are counted in `dropped.errors` and not described: which errors were dropped is not
  known, and a window's `errors.count` counts only the lines written. A handled line goes through the
  same drop-oldest queue as samples, so a stalled output can drop it (counted in `dropped.samples`),
  and it is lost if the process exits before the queue is written. Its `traceId` is the request in
  whose async context the call runs: a call outside it (a framework hook that runs after the
  request's context ended) carries none. `errorMiddleware` of `pharn-node-diagnostics/express` and
  `pharnNodeDiagnosticsPlugin` of `pharn-node-diagnostics/fastify` go by the request they are given instead (see "Route
  templates" below), and `errorHandler` of `pharn-node-diagnostics/hono` by the request `@hono/node-server`
  hands to Hono. `exceptionFilter` of `pharn-node-diagnostics/nestjs` goes by the request Nest gives a filter; it does
  not see an error that another of your filters catches, unless you wrap that one too, because Nest runs
  one filter per exception. Outside HTTP (a GraphQL resolver) it uses the trace it runs in. The Fastify
  plugin sees only what Fastify passes to `onError` hooks: not an error your own
  error handler throws, nor one thrown after the response was sent or in an `onResponse` hook, nor a
  stream that fails after its first bytes went out (its span is marked `aborted`). The Next.js recipe is
  for a long-lived server; on a serverless function nothing reads the agent's output.
- **The Express, Fastify, Hono and NestJS integrations leave out client errors.** An error whose `statusCode` or
  `status` is an integer from 400 to 499 gives no line and is not counted in `dropped.errors`; the
  request's span keeps its status code. The rule reads the error, not the response: an error that carries
  a 4xx status from an upstream call is left out even when the app answers 500, and an error with no
  status is reported even when the app answers 400. Hono's `HTTPException` and
  NestJS's `HttpException` carry their `status`, so one with a 4xx status is left out, in NestJS also
  outside HTTP. The rule does not apply to your own `captureError` call, `reportNextError`, `reportError` or
  `wrapHandler`.
- **The same handled error is written once per trace, by object.** A trace is one request or one
  `runWithTrace` call, so in a long `runWithTrace` later repeats of one error object are neither
  written nor counted. An error object shared between requests is written once for each. These repeats
  still write a line each:
  - calls outside any trace or with tracing off (`PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0`);
  - your own call outside the request's async context (a `data` or `end` listener on `req`, or inside
    `runWithTrace`) and then `errorMiddleware` or `pharnNodeDiagnosticsPlugin`, whose line is the one with the
    request's `traceId` and `route`;
  - a thrown primitive (`throw 'text'`);
  - an error wrapped in a new one.
- **Route templates: what `route` can and cannot say.** Only an app that uses a framework integration
  has them; today those are `pharn-node-diagnostics/express`, `pharn-node-diagnostics/fastify`,
  `pharn-node-diagnostics/hono` and `pharn-node-diagnostics/nestjs` (`API.md` has the rule for each kind of route:
  [Express](./API.md#pharn-node-diagnosticsexpress), [Fastify](./API.md#pharn-node-diagnosticsfastify),
  [Hono](./API.md#pharn-node-diagnosticshono), [NestJS](./API.md#pharn-node-diagnosticsnestjs)), and, for Next.js, `reportNextError`
  ([its rules](./API.md#pharn-node-diagnosticspharn)).
  - **In Express, the mount path of a mounted router is left out of `route`.** `router.get('/:id')`
    mounted at `/users` and at `/orders` reads `/:id` in both, so `route` alone does not tell them
    apart; the span's raw `path` does. `req.baseUrl` gives the mount path only as request text, which
    can hold ids.
  - **In Express, the last matched route wins.** When a route calls `next()` and a 404 or an `app.use`
    handler answers, `route` still names that route. So it does for the 404 of a `HEAD` request to a
    path that has only, say, a `POST` route.
  - **In Fastify, the plugin covers the instance it is registered on** and the plugins registered
    there. Registered inside one plugin, it covers neither the root's routes nor those of a sibling
    plugin. A request that an `onRequest` hook added before it answers has no `route`.
  - `app.inject()` in Fastify goes through no HTTP server, so such a request has no span. Its errors
    have no `traceId` and no `route`, unless a handler calls `app.inject()` while serving a request: then
    they carry the `traceId` and the `route` of that outer request, not the injected route's.
  - It needs tracing: with `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0` neither spans nor errors carry it. As with
    `captureError`, nothing is recorded in the first milliseconds after the import.
  - The integrations find the request's trace from the request itself, in any async context, until the
    response has finished or was aborted; after that they report an error in the trace they run in,
    which can be another request's. Your own `captureError` always uses the trace it runs in, so
    outside the request's context its line has no `route`, or another request's, and inside
    `runWithTrace` it has none. An app that wraps `req` in another object before Express gets no `route`.
  - CI tests Express 5 and Fastify 5 (5.12.10). Express 4 was checked by hand. The Fastify plugin's tests
    were run once by hand on Fastify 4.29.1, 4.10.0 and 4.9.2 (`API.md` says
    [what differs](./API.md#pharn-node-diagnosticsfastify)), so another 4.x release could differ unseen. On
    Fastify 4 the root route of a plugin with the prefix `/v1` reads `/v1/` for a request to `/v1/`.
    Before 4.10 Fastify gives the plugin no route.
  - **With Hono, only failed requests have a `route`.** The integration is an `app.onError` handler,
    with no middleware, so the spans of other requests carry none, and request times per route
    (`routes`) and the commit comparison cover failed requests only.
  - **With Hono, a pattern that ends in `*` is never the `route`**, because middleware is registered
    with one. When middleware on `/api/*` throws, `route` is the first route after it that matches the
    request (middleware on a pattern without `*` counts as one), which need not be the one that would
    have answered. An error of a real wildcard route (`app.get('/files/*')`) has none, unless a route
    registered after it matches the request too: then it has that one's.
  - The Hono integration works where Pharn Node Diagnostics runs: Node.js 22.18 or later, with `@hono/node-server`.
    Bun, Deno and Cloudflare Workers are not covered. CI tests Hono 5. Hono 4.13.28 and 4.9.9 were
    checked by hand, so a later 4.x release could change it unseen. From 4.8.0 to 4.9.8 an error that
    middleware on `/api/*` throws before the handler runs has no `route`.
  - **With NestJS, the filter gives only failed requests a `route`.** For the others too, add
    `requestMiddleware` on the Express adapter or `pharnNodeDiagnosticsPlugin` on the Fastify one.
  - **With NestJS, most errors of a middleware have no `route`.** On the Express adapter, a middleware
    bound to one HTTP method can leave its own pattern, such as `/*path`, also on a 404.
  - CI tests NestJS 12 (12.7.6) on both adapters. The same tests were run by hand on 11.2.15 and
    10.4.22 (`API.md` says how), so another release of 10 or 11 could differ unseen. The handling of
    GraphQL errors was checked through Nest's external context creator, not with `@nestjs/graphql`.
  - **With Next.js, only failed requests have a `route`.** It comes from `onRequestError`, which Next.js
    calls for errors only, so the spans of other requests carry none. Request times per route (`routes`)
    and the commit comparison cover failed requests only.
  - **With Next.js the route goes to the trace the hook runs in.** Outside a request's async context the
    error line has no `route` and no `traceId`. When the hook runs after the response was sent, the error
    line has the `route` and the span, written by then, does not. That is so for a stale page that fails to
    revalidate in the background: the request is answered from the cache, and its span has no `route`.
  - **With Next.js some routes are not the route's own path.** An App Router folder named `page` or `route`
    at the end of a route loses that segment: `/blog/page` reads `/blog`. Next.js passes some errors with the
    file's entry (`/blog/[slug]/page`), and the two cannot be told apart.
  - **An error thrown in the Next.js proxy is missed.** On Next.js 16.4.6 a `proxy.ts` that threw, in the
    Node.js runtime (the default), answered 500 and Next.js did not call `onRequestError`. There is no error
    line, and `reportNextError` sends nothing.
  - The Next.js route was checked by hand in one app on Next.js 16.4.6 (Turbopack build, `next start`,
    Node 24, macOS, 2026-12-24): App Router pages and route handlers with dynamic, catch-all and grouped
    segments, a parallel slot, an intercepting route, a background revalidation, and a Pages Router page and
    API route. The hook ran in the request's async context each time. Not run: Next.js 15, webpack builds,
    `output: 'standalone'`, Windows, Server Actions, and the observatory entry under Next.js. CI runs no
    Next.js: its tests pass arguments of the same shape.
- **An error's signature groups by function, not by line, and can merge or split bugs.** Each error
  a window lists carries a `signature` (`errorSignature`, docs/API.md "Error signature"): the
  class plus the source file and function name of its 3 innermost in-app frames. An edit that moves
  a line, a column or the message keeps it, so a bug stays one group across deploys. Where it fails:
  - **two bugs merge** when they share the class and the top 3 in-app functions: two different
    `throw`s in one function, two errors that differ only below the third in-app frame, or only in
    their message or `code` (neither is read). Two anonymous functions of one file count as the same
    function (flag `anonymous`). Without in-app frames, files with the same basename in different
    directories count as the same file (flag `no-in-app-frames`), and an error with no usable frame
    at all groups by class alone;
  - **one bug splits** when its function or file is renamed or moved (a rename is a new signature by
    design), when a frame enters or leaves the top 3 (an inlined helper, a new wrapper, a different
    caller of a shared helper), when the class name changes, or when the same error is seen once
    with and once without in-app frames: a collector with a repository root and one without, or an
    error whose symbolization failed or was skipped (it keeps the agent's frames, without `inApp`).
    It also splits once when `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` (or `--repo-subdir`) is set, changed or removed:
    the paths the signature is built from change.
    A frame left `unmapped` names the built file and its function as built, so a minifier's names
    change with every build (flag `unmapped`); a plain JavaScript app with no source maps gets the
    flag too, although its names are stable.

  A signature with any flag is `unstable`: shown as weak, never hidden. The rule is versioned (`v1:`),
  so a later rule cannot mix its groups with these.

## 4. Security limits

- **No TLS.** The dashboard is plain HTTP. Remote access needs an authenticated tunnel or a
  reverse proxy. The token gate stops casual access, not a network attacker. The session cookie is
  never marked `Secure`, because the dashboard itself always serves plain HTTP; a TLS-terminating
  proxy in front of it does not change that.
- **What is recorded is not redacted.** Pharn Node Diagnostics records method, the first 256 characters of the path
  as requested (no query string), status and timing, and nothing else from a request. Of a request the
  app sends it records method, status and timing, and the host and path only with
  `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1`. A secret in a
  path segment is recorded as is. The OTLP exporters' `metadata` profile sends no path.
- **Error messages are off by default, frames are not.** An `error` line never carries the error's
  message unless `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1`, since a message can hold user data; with it on, the
  message (cut to 1024 characters) reaches the output, the collector's windows and the dashboard, as
  it is. It is redacted only on its way to a content endpoint, off by default (section 6).
  The class name, the `code` (only letters, digits and `_`) and the frames' file paths and function
  names are always recorded, so a file path that holds a secret is recorded as is.
- **Sandboxed rules are limited, not safe.** `isolated-vm` constrains memory, time, result size and
  reach, but it is a defense in depth, not a guarantee. Load only rules you would run anyway.
- **Worker memory limits are best-effort for custom workers.** A worker file that makes one large
  native allocation (for example `JSON.parse` of a big string) can exceed its `resourceLimits` far
  enough to abort the whole process. The analyzer's own workers cap their input to avoid this; the
  heap-snapshot worker also rejects JSON nested more than 64 levels deep.
- **The symbolizer's confinement is only as narrow as the working directory.** `symbolizeStackFrames`
  reads only files inside the working directory unless `roots` names other directories. `roots: null`
  turns confinement off. A broad working directory (`/`, `$HOME`) confines little, and Pharn Node Diagnostics does
  not detect or refuse one.
- **A source map the worker heap cannot decode is reported as malformed.** Any file a frame names
  inside the roots, `node_modules` included, can carry a source map. The symbolizer refuses one
  before decoding it when its `sources` is not an array or its `mappings` is not a string (in the
  map or any section), or when its mappings are longer than 1/32 of the free worker heap: decoding
  costs about 20 bytes of heap per mapping byte. A genuine map that large is not symbolized either.

## 5. Packaging

- **One agent per process, main thread only.** `--import` and `--require` preloads run in every
  worker thread and are passed on to `child_process.fork` and `cluster` children. The agent starts
  only in the main thread, so worker threads are not sampled: their event loops, heaps and GC do not
  appear, and their streams and HTTP servers are not patched. Each forked or cluster child is its
  own process and runs its own agent; every line carries the writer's integer `pid`, and the
  collector's windows follow one process per stream (see "Windows and spans are for one process per
  stream" in section 2). An error that ends a worker thread is recorded by the main thread (see "Errors
  of worker threads" in section 3).
- **The observatory entry follows the same rule.** It starts on the main thread only. Each cluster
  process, the primary too, has its own worker thread and sends its own errors and counts. Do not
  bundle the entry: its worker is a file of its own, found next to the installed module.
- **ESM and CJS can both be loaded.** The package ships both formats. If an application loads
  `pharn-node-diagnostics/agent` once through `import` and once through `require`, it gets two copies of the module
  (the "dual package hazard"). The agent itself starts only once per process, and only the copy
  that started it patches `write` and `emit`, once. The patches are never removed and are inert
  when disabled: they pass every call straight through, so `write` and `emit` keep working. Each
  copy still keeps its own trace context. `captureError`, the Express middlewares, the Fastify plugin,
  the Hono handler and the NestJS filter reach the running agent from either copy, so the two formats can be mixed
  there. Pick one format per process otherwise.
- **Platform.** Pharn Node Diagnostics is developed on Linux and macOS. The required CI checks run on Linux; a
  non-required smoke job runs the build, the exports check and the test suite on Windows and macOS.
  The packed-package install check runs on Linux only, the release-workflow check is skipped only on
  Windows (it also runs in the macOS smoke job), and releases are packed on Linux: a tarball packed on Windows has no execute bit on the `pharn-node-diagnostics` bin.
- **No graceful shutdown from a signal on Windows.** On Windows, `process.kill()` with `SIGTERM` or
  `SIGINT` ends the process without running its signal handlers. So `pharn-node-diagnostics serve` and
  `examples/express-app` stop without closing the dashboard, flushing the collector or printing the
  `counts:` line. Ctrl+C in a console window still delivers `SIGINT` and shuts down gracefully. The
  tests for signal-driven shutdown are skipped on Windows.
- **A stuck stdout reader blocks `pharn-node-diagnostics serve` on Windows.** Node writes to a stdout pipe
  synchronously on Windows, so when the reader of `pharn-node-diagnostics serve`'s stdout stops reading, the
  passthrough of the app's lines blocks the whole process, dashboard included, instead of dropping
  lines past 1 MiB waiting as it does on Linux and macOS. A terminal is not affected. Pass
  `--no-passthrough` when stdout goes to a reader that may stall. The test for the 1 MiB bound is
  skipped on Windows.
- **On Windows, a stalled stdout reader holds one thread-pool thread.** Node writes a stdout pipe
  synchronously on Windows, so writing through `process.stdout` would stop the whole app once a
  stalled reader let the pipe fill. When stdout is a pipe on Windows, the agent writes its lines to
  fd 1 itself instead, with asynchronous `fs.write`, which runs on libuv's thread pool. The app
  keeps running and the agent's bounded lanes drop the oldest lines and count them, as on Linux
  and macOS. The cost: while the reader is stalled, the one write in flight holds one of the
  pool's threads (4 by default, `UV_THREADPOOL_SIZE`), so the app's asynchronous `fs`,
  `dns.lookup`, `crypto` and `zlib` calls have one thread fewer until the reader reads again; and
  each agent line costs a thread-pool round trip. The app's own writes to `process.stdout` are
  untouched and still block on a full pipe there: that is Node's behaviour, with or without the
  agent. `stdout-stalled-reader.integration.test.ts` checks this on every platform: with nobody
  reading for 5 s, the app's 100 ms timer must keep firing and the agent's later sample lines must
  report drops. On the Windows smoke job (Node 22.18) the longest gap between the app's reports
  was 117 ms and the agent dropped 246 sample lines; before this change the app stopped there for
  over 3 s. On macOS (Node 24) the longest gap was 104 ms, with about 64 KiB queued in
  `process.stdout` and 1519 sample lines dropped.
- **Windows does not apply POSIX directory modes.** A directory made read-only with `chmod` stays
  writable on Windows, so the test that a heap snapshot into a non-writable directory is refused is
  skipped there.

## 6. The pharn.dev link

The link to pharn.dev (`pharn-node-diagnostics/pharn`, or `pharn-node-diagnostics serve` or
`pharn-node-diagnostics/observatory` with `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`) is
decided in [`decisions/0001-PHARN-DEV-LINK.md`](./decisions/0001-PHARN-DEV-LINK.md). It is off
until a key is set, and it sends error locations and request counts only. Redacted error messages go
apart from it, only with `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` on under `pharn-node-diagnostics serve`, or from a
`createPharnContentExporter` of your own (the last item of this section). Metrics and traces go to
pharn.dev only over OTLP (section 2): with `pharn-node-diagnostics serve --otlp-observatory` or
`PHARN_NODE_DIAGNOSTICS_OBSERVATORY=1`, or when an OTLP endpoint names pharn.dev. The address the first two send to is
provisional until pharn.dev's OTLP intake exists
([`decisions/0003-OBSERVATORY-CLIENT.md`](./decisions/0003-OBSERVATORY-CLIENT.md)). So by design the link
cannot tell some things:

- **Errors that differ only by message look like one error.** The link never sends the message, so two
  errors with the same class, code and frames are the same error to the receiver.
- **No grouping by route.** The request path, the query and the `route` template are never sent,
  so the receiver cannot say which endpoint an error came from, only which code raised it.
- **Where, not why.** No variable values, request data or source code are sent: the link points at
  the line, not at the input that broke it.
- **The commit is what the deploy says it is.** The commit sha comes from the application's
  configuration; a wrong value gives a wrong commit, and the frames then point into that commit.
- **Frames are only as good as the source maps.** Code that is built or bundled without source maps
  reports locations in the built files. Frames are those V8 records: `Error.stackTraceLimit`
  (10 by default) caps their number, and async callers that V8 does not keep are missing.
- **A secret in a name is caught only when it looks random.** An error's class name, code and
  function names are text the application writes. One with 20 or more letters and digits in a row,
  digits in at least two places, is not sent, unless the run is words and numbers
  (`Base64ToUtf8ConversionError`): that is most long tokens and hex digests, not all. A name with a
  small letter after a digit (`Secp256k1InvalidSignatureV2Error`) or many capitals still counts as
  one. A short or word-like secret (`hunter2`) is sent, and so is one in an in-app frame's file path,
  which is not checked because bundlers put hashes there. An error whose class name is caught is not
  sent at all, and counts in `pharn.dropped`. The signature is still a hash over those names.
- **The environment comes from the key.** No environment name is sent; one key used in two
  environments merges their errors.
- **In version 1 the runtime version is the sender's.** Under `pharn-node-diagnostics serve` that is the Node.js
  running `pharn-node-diagnostics serve`, not necessarily the app's. Version 2 sends the version in the app's header
  line and none when it has not seen one. With several processes on one stream, that is the followed
  process's version (section 2), also for the errors of the others. An exporter knows only the last header line: a collector of
  your own that reads several processes into one exporter at the same time, or a process that wrote no
  header line (an older agent, a crash in the first interval) after one that did, can give an error the
  wrong version. So can a process restarted
  into the same stream with the same pid on another Node.js version, for an error whose frames were
  still being symbolized.
- **Frames come from a group's first error.** Errors are grouped by signature, origin, code and
  commit within one interval (10 s under `pharn-node-diagnostics serve`); the frames sent are the first error's,
  so another error of the group that differs only in a line number inside the same functions is
  counted, not shown.
- **A request count is what the agent's counter saw.** The per-commit `traffic` counts the HTTP/1
  requests to `node:http` and `node:https` servers on the main thread of every process on the stream
  (section 2), from the agent's start, with or without tracing (CORE-1147).
  - HTTP/2, `CONNECT` and upgrades the app handles are not counted.
  - A process that serves no HTTP (a worker, a queue consumer), or received no request in the
    interval, sends no entry: no request data, not zero requests.
  - The count comes with each sample line, so it can land in the interval after the requests.
    Requests after the last sample line are missed when the process is killed, when tracing is off,
    or when no spans are written next to an OpenTelemetry SDK (section 3): at most one interval's
    requests. Any other clean exit still writes their spans, which are counted. Then only the requests
    whose spans the agent dropped, or that started in the same millisecond as that line, are missed.
  - A clock set back near a sample line can make the count a little too high or too low. The next
    requests correct it, unless the process exits first.
  - Without a header line (the collector joined the stream late), the count starts at the first
    sample line the collector reads, and names no commit. Of the requests before that line, only
    those whose span the collector read are counted.
  - A process restarted with the same `pid` on the same stream (a container) counts from 0 again at
    its header line. Without one it is seen by its counter going down; when its first count is
    already at or above the old one, up to the old total is missed.
  - An older agent writes no counter. Its spans are counted instead, and the spans it dropped are
    sent as `dropped` and mark the count as a lower bound (`lowerBound: true`). A collector that joins
    late counts all the spans dropped until then in its first interval.
  - On a serverless function the count is one of `countRequest` calls, or of invocations of a handler
    in `wrapHandler`, instead (section 7).
- **Without `--repo-root`, no frame has a location.** A frame is sent with a path only when the
  collector marked it in-app; without a repository root every frame is sent with its function name
  alone, and the signature falls back to file basenames (section 3). `pharn-node-diagnostics serve` warns about it
  once at start. The dashboard counts the accepted requests whose errors had no in-app frame, with or
  without a root; an error raised wholly in a dependency or in Node's own code also has none, so the
  count alone does not prove the root is wrong. Requests sent while `pharn-node-diagnostics serve` shuts down are
  not shown: the dashboard has closed by then.
- **Do not combine the observatory entry with `countRequest`, `reportError` or `wrapHandler`.** Each sends
  on its own, so the same requests would be counted twice, and an error passed to `captureError` too.
  Unlike them, the observatory reads only `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`: on a Vercel preview it uses that key as well.
- **`reportNextError` leaves the send to the observatory while its agent takes errors.** The error is then
  sent once, within the agent's limit of 10 handled errors a second (section 3). Before the agent has read its
  config, after `close()`, after the worker thread failed, or when a config file turns the agent off,
  `reportNextError` sends the error itself, by its own rules: paths are relative to its `root` option, not to
  `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`, and a Vercel preview needs the preview key. Neither `close()` nor `process.exit()`
  waits for that send. Errors the worker thread had not sent when it failed are lost.
- **One key in two places counts a Next.js error twice.** `reportNextError` sends from the app when
  `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` is set there, and so does a `pharn-node-diagnostics serve` that has a key and reads the output of the
  app's agent. Set the key for one of them. `pharn-node-diagnostics serve` also sends the request counts.
- **A failed background revalidation counts twice when `reportNextError` sends it.** Next.js 16.4.6 was seen
  to call `onRequestError` twice for that one error. The agent records it once, so `pharn-node-diagnostics serve` and the
  observatory count it once. `reportNextError`'s own send takes each call, so it counts 2 there. That count
  follows from the code and was not seen at an intake.
- **The observatory entry has no dashboard.** It writes nothing to stdout, so a `pharn-node-diagnostics serve` at the
  end of a pipe gets no agent lines.
- **Delivery is best-effort and bounded.** The exporter keeps at most 100 groups per interval and
  10 requests; past that, errors are dropped and counted in `pharn.dropped`, as are errors still
  failing after 3 retries, refused by the intake, or waiting when `pharn-node-diagnostics serve` stops (it tries
  for 2 seconds at shutdown). A process killed without a signal loses what it had queued. After a
  401 or 403 nothing is sent for 5 minutes.
- **Per-commit request counts are counts, not traces** (from phase 3). Requests an older agent
  dropped the spans of are sent as their own count, so an error rate per commit is a bound, not an
  exact figure, whenever that count is above 0.
- **Redaction of error messages is best effort.** It is off by default, and there are two ways to turn
  it on: `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` for `pharn-node-diagnostics serve`, and `createPharnContentExporter` in code, which
  does not read that switch. Redaction works on the shape of words, and knows no names. The rules are in
  [`API.md`](./API.md#pharn-node-diagnosticspharn).
  - Sent as they are:
    - names of people and places;
    - a user name, host name or secret of letters only, also joined by `_` or `-`, with no label or
      known prefix, unless its letters look random: `alice`, `db-internal`, `opensesame`,
      `abcd-efgh-ijkl-mnop`;
    - a secret after a label with no `:`, `=` or `->` right after it: `password is hunter`,
      `password 'hunter'`, `password for alice: hunter`, `<password>hunter</password>`;
    - plain words after the closing quote of a labelled value, or on a next line that is not indented;
    - a value whose label is spelled with a look-alike letter of another script;
    - the second and later words of a quoted value after `Bearer` or `Basic`, and the value of a label
      the rules do not know, such as `oauth: opensesame`;
    - numbers of up to 5 digits, also with a fraction, and fewer than nine digits in spaced groups: a
      PIN, a postcode, `555 0104`, coordinates such as `52.22977`;
    - plain words of user text that an error quotes, such as a JSON parse error.
  - An id (`[id:…]`) is a pseudonym, not anonymous. The endpoint gets the key as the bearer token of the
    same request. So whoever runs it can recover any value from a small set by trying them all: an IPv4
    address, a numeric id or a short phone number, an email from a list.
  - Masked without need:
    - the rest of the line after a label and a sign, and the indented lines after it. This also hits
      words that only contain a label: `author:`, `keyword:`, `passed:`, `side:`, `ping:`,
      `TokenExpiredError: jwt expired`, and a line with a URL that has `?user=` in it;
    - names with a dot: `this.foo.bar`, `JSON.parse`, `Node.js`;
    - class names with many capitals (`DOMException`, `XMLHttpRequest`) and words of 20 letters or more;
    - the word after `Basic`, as in "Basic validation failed", and lists such as `404,500,503`;
    - `utf8`, `P2002`, `application/json`, versions, dates and file paths become ids, and a long hex id
      becomes `[secret]`, so two of them cannot be told apart.
  - Only the first message of each error group in each 10 s window leaves, and it stands for the others.
    The window is one for all groups, so a group seen at the end of one and at the start of the next
    sends two.
  - The observatory entry, `reportNextError`, `reportError` and `wrapHandler` never send a message.

## 7. Serverless platforms

Checked on Next.js 16.4.6 and Node 24, run locally; see
[`reviews/SPIKE-SERVERLESS-NEXTJS-2026-11-29.md`](./reviews/SPIKE-SERVERLESS-NEXTJS-2026-11-29.md).
Only the frame mapping in section 8 was checked on Vercel itself.

- **A Next.js app run as a server is supported.** Under `next start` or the `output: 'standalone'`
  `server.js`, the agent loads from `instrumentation.ts` `register()` (dynamic import, guarded by
  `NEXT_RUNTIME === 'nodejs'`), samples, and traces requests like any `node:http` server.
- **On a serverless function (Vercel, AWS Lambda and the like) only errors, and request counts where
  the code calls `countRequest` or wraps its handler with `wrapHandler`, are supported.** There is
  no pipe into `pharn-node-diagnostics serve`: sample and span lines go to the function's log. A suspended instance
  runs no timer; the first sample after it resumes reports the suspension as `suspendedMs`, not as
  event-loop delay, when it lasted longer than the bound in section 9 (5 s at the default
  interval), and a shorter one still shows as delay. Lines still queued when the platform stops an
  instance are lost.
- **Errors need the send to finish before the instance is suspended.** Next.js awaits
  `onRequestError` before a route handler's response, so a slow send delays the 500, and does not
  await it for a Server Component error, so the send outlives the response. `reportNextError`
  (`pharn-node-diagnostics/pharn`, CORE-548) therefore never makes the hook wait: it hands its
  requests to the platform's `waitUntil` (`@vercel/request-context`). Where a platform offers no
  `waitUntil`, a request runs on its own for at most 5 s and an instance frozen first loses it.
  It maps its frames in-process through the `.map` next to each chunk, which the function has only when
  `addNextServerSourceMapsToTraces` ran at build time; without it every chunk frame is sent at its
  built position, flagged `unmapped` (section 8). From a Vercel
  deployment whose `VERCEL_ENV` is not `production` it sends nothing without a separate preview key.
  Checked locally under `next start` (examples/nextjs-app); the send and the mapping were also run
  on a Vercel preview (section 8).
- **A burst of errors is counted, within limits (CORE-1142).** Each instance sends an error at once
  and its repeats within a second as one group with their count, keeps at most 10 requests in flight,
  and pauses after a network error, a timeout, a 5xx, a 408 or a 429: for 5 s, or for a 429's
  `retry-after` (1 s to 60 s).
  - **A repeat can hold the function up to 1 s longer**, plus its send, through `waitUntil`. So can an
    error held back by the 10 requests in flight or by a pause.
  - **Held errors can be lost.** No timer runs across a pause, so what was held waits for the first
    error or counted request after it. An instance reclaimed before that loses it.
  - **At most 50 different errors are held.** One past that is reported on the instance (`onError` or
    a process warning, once per failure streak) and not sent. Its count is not sent either: the
    payload schema has no field for it, so pharn.dev cannot tell that errors are missing.
  - **Some failures lose the errors.** After a network error, a timeout, a 5xx, a 408 or a 429 the
    errors of that request are held and sent again, unless 50 other errors are waiting by then: those
    that no longer fit are lost, and the report of the failure says how many. After any other failure
    (a redirect, a 400, a 401 or another 4xx) they are lost.
  - **A request that timed out can be counted twice.** The instance cannot tell whether the intake
    took it first, so its errors and counts are sent again, in a new body.
- **Which deploys have an error rate.** One whose request counts are sent: a server that loads
  `pharn-node-diagnostics/observatory`, or is piped into `pharn-node-diagnostics serve`, with a key (section 6), a Next.js
  app on a function whose code calls
  `countRequest` (`pharn-node-diagnostics/pharn`, CORE-1140), and a function without Next.js whose handler
  is in `wrapHandler` (CORE-1152). With `reportNextError` or `reportError` alone, or in the Edge
  runtime, no count is sent and there is no error rate. On a
  function the rate is approximate:
  - **The last counts of an instance are lost.** There is no timer to rely on, so counts wait for the
    next error, or for a request counted a minute or more after the first unsent one. An instance
    that is reclaimed first loses them; one that served a single healthy request reports nothing.
    Errors are sent at once, so the rate reads high, most of all with many short-lived instances.
    The loss is not known to the instance, so it is not marked as a lower bound.
  - **Only code that calls it is counted.** Static and cached responses, a CDN's, and the Edge
    runtime's are not. An error from code that does not call it is still sent, so the rate can
    pass 100 %.
  - **It counts calls, not requests.** Call it once per request, in code that runs per request: a
    route handler, a Server Action, a page with `dynamic = 'force-dynamic'` or after
    `await connection()`. Elsewhere it counts renders. During `next build` it counts nothing.
    Two calls in one request count it twice, and the rate reads low: a Server Action that calls
    `revalidatePath` or sets a cookie renders its page again in the same request, so leave the call
    out of that action when the page has it.
  - **Delivery is one attempt.** Counts of a send that failed with a network error, a timeout, a
    5xx, a 408 or a 429 go with a later one, and are counted twice when the intake had stored them
    before the timeout. Counts of a refused send (a 401, another 4xx) are lost with it.
  - The counts are tested against a local intake and were checked under `next start`, not on Vercel.
- **AWS Lambda: `wrapHandler` and `reportError` (CORE-1152).** Tested with Lambda-style handlers against
  a local intake, not measured on AWS itself.
  - **The last minute's counts are lost when the instance is retired.** Nothing is sent then: there is
    no Lambda extension and no SIGTERM handler.
  - **Each failing invocation sends its own request.** The instance is frozen after it, so the second
    that groups repeats ends early. In `wrapHandler` it sends two when something was already due: errors
    held through a pause, or counts that have waited a minute. Those leave when the invocation is
    counted, before its own error.
  - **An intake that is slow or down delays an invocation that sends**, by up to `timeoutMs` (default
    5 s). `wrapHandler` stops waiting 500 ms before the time the context says is left, also for an
    error reported with `reportError` inside it. A request cut off then goes on when the instance runs
    again, and the next invocation waits for it within the same limits; it is lost if the instance is
    retired first. `reportError` without the wrapper has no such limit: set `timeoutMs` below the
    function's timeout, which is 3 s by default. Where one process runs several invocations at once,
    `reportError` in an unwrapped handler also resolves at once while a wrapped one is running.
  - **Only what the handler throws, or the code reports, is sent.** An error while the module loads, a
    timeout and a crash of the process are not.
  - **An invocation that Lambda retries is counted again**, and so is its error.
  - **Async handlers only.** One that answers through a callback is not supported.
  - **Source maps.** Frames are mapped through the `.map` next to the bundle, as in section 8. A map
    whose sources lie outside the root (`process.cwd()`) is refused and the frame stays `unmapped`: a
    bundle built from `src/` into `dist/` and deployed without its `dist/` folder names `../src/`. Under
    `node --enable-source-maps` the stack names source files, which have no map, so every frame is sent
    `unmapped`.
- **Frames point into bundled chunks.** They map back to the source file and line only through the
  chunk's `.map` file. Next.js writes server maps by default, but the standalone output and a Vercel
  function leave the chunk maps out unless a build step adds them (section 8).

## 8. Next.js server frames, mapped in-process

Decided and checked in CORE-550 on Next.js 16.4.6 (Turbopack), under `output: 'standalone'` and on
a Vercel preview deployment; the evidence is in
[`reviews/SPIKE-SERVERLESS-NEXTJS-2026-11-29.md`](./reviews/SPIKE-SERVERLESS-NEXTJS-2026-11-29.md).

- **The supported path: the maps ship with the function and the frames are mapped there.** Add
  `addNextServerSourceMapsToTraces` (from `pharn-node-diagnostics/analyzer`) to `next.config` as
  `compiler.runAfterProductionCompile` (the snippet is in [`API.md`](./API.md), "Error frames on a
  serverless function"). `reportNextError` (section 7) then maps each error's frames with
  `mapErrorFramesInProcess`, which reads the `.map` next to each chunk in the function's own
  process (no worker pool, no `pharn-node-diagnostics serve`) and returns the repository path and line; it runs
  after the hook has returned, inside the promise handed to `waitUntil`. Sending
  unmapped frames for a receiver to map from uploaded maps is not supported: it would need a
  receiver that holds every build's maps.
- **Why a build step.** Next.js writes a `.map` next to every server chunk, but the file traces
  (`.next/server/**/*.nft.json`) that `output: 'standalone'` and Vercel package a function from list
  the chunks without their maps: a Vercel function had no `.map` at all, the standalone folder only
  the route entries'. A Turbopack build ignores `outputFileTracingIncludes` globs under `.next`
  (a glob outside `.next` is added; `./.next/server/**/*.js.map`, `.next/**/*.map` and
  `./.next/BUILD_ID` are not). The step runs after compilation, before Next copies the standalone
  folder and before Vercel's adapter reads the traces, and appends each traced chunk's map to the
  trace. It relies on two things Next.js could change: the `runAfterProductionCompile` hook, and the
  trace file's `files` list.
- **No source leaves the build, and none is sent.** The step rewrites every map it ships without
  `sourcesContent`, so the function carries mappings and file names, not source text; the mapper
  reads only `sources` and `mappings` and never copies anything else into a frame. Maps nothing
  traces keep their `sourcesContent` in `.next` on the build machine. Without the step, nothing is
  shipped and every chunk frame is unmapped.
- **A frame that cannot be mapped says so.** No map next to the chunk (the step was not run), a
  position the map does not cover, a malformed map, a built file or map over 8 MiB
  (`DEFAULT_MAX_IN_PROCESS_MAP_BYTES`), or a file outside the root: the frame keeps its built
  position and is `unmapped: true`, never a line guessed from a neighbouring one. An unmapped chunk
  frame is in-app with the chunk's path (`.next/server/chunks/...`), so its signature changes with
  every build (section 3).
- **The root is the working directory.** Reads are confined to `repoRoot`, default
  `process.cwd()`: `/var/task` on a Vercel function, the standalone folder under its `server.js`
  (which changes into its own directory). The map's `sources` (`../../../lib/thrower.ts`, relative
  to the chunk) resolve inside it to the repository path. A server started from another directory
  needs `repoRoot` set.
- **In a monorepo, name the app's folder.** Paths are relative to the root, so for an app in
  `apps/web` they lack that folder. `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR=apps/web` puts it before every in-app path
  that `reportNextError`, `reportError`, `wrapHandler` and the observatory entry send, and that
  `pharn-node-diagnostics serve` keeps and sends (there also `--repo-subdir`). Pharn Node Diagnostics does not check that the folder exists or that it is the right one.
  - The folder is always added, also when a path already starts with it. When the root is already
    the root of the repository, leave the setting unset, or the folder appears twice.
  - A path that is over 512 characters with the folder is left out: its frame is kept and sent as
    not in-app (`inApp: false`). The other frames keep their paths.
  - A source outside the root, such as a shared package in `../../packages/x`, is still refused
    (unmapped). To map such code, use the repository as the root and leave the setting unset.
  - Checked by tests on a fixture: a built Next.js chunk with its map, in `apps/web` of a temporary
    repository. It was not checked on a real Vercel deployment with a Root Directory, where the
    working directory decides what the paths start with. Look at the paths of the first error there.
- **The cost is on the function's event loop, once per chunk per instance.** The first error that
  needs a chunk reads and parses its map on the calling thread: 12 to 22 ms under the standalone
  server on a laptop, about 55 ms on a cold Vercel instance (the dynamic import included). The
  decoded map is then kept in the process (CORE-601): a later error, or one that arrives while the
  map loads, reuses it. A repeat costs a `stat` of the built file and the position lookup: on a
  laptop, two frames of one built file took 10 ms then 0.1 to 0.2 ms for a 283 KiB map, and 26 ms
  then 0.1 to 0.2 ms for a 1,403 KiB one (not measured on a Vercel preview yet). The cache is keyed
  by resolved root, `maxFileBytes` and built file, and holds at most 128 maps and an estimated
  32 MiB of heap (20 bytes per byte of `mappings`, section 4), least recently used out first; a
  map above 32 MiB of estimate is used for the call and not kept. A built file whose size or
  modification time changed is read again; a missing or unusable map is remembered as unmapped
  until then. The maps add to the function's size (66 maps for the 6 traces of the test app; a
  real app's chunks have larger maps).
- **Only the chunk's own frames.** The Next.js runtime frames (`node_modules/next/...`) and Node's
  are not in-app and are sent with their function name only. A Server Component's frame is often
  inlined by the minifier into the throw site, so the one in-app frame is the line that threw.

## 9. A stopped process

- **A stopped process is not sampled.** A process stopped by `SIGSTOP`, a paused container, a
  suspended serverless instance or a sleeping machine runs no timer, so it writes no sample while
  it is stopped, and no window closes for it (the dashboard shows `stale`).
- **A resume shows as a suspension, not as event-loop delay.** The event-loop histogram's own timer
  is late by the whole stop, so the first sample after a resume would report the stop as a stall (a
  10 s stop read as a 10 s p99). The agent compares the monotonic time since its previous tick with
  the interval instead. When the gap is longer than `max(5 × PHARN_NODE_DIAGNOSTICS_INTERVAL_MS, 1 s)` (5 s at the
  default interval), the event loop spent more than half of it idle and the process used less CPU
  time than half of it, that sample carries
  `suspendedMs` (the gap minus the interval, integer milliseconds) and its `eventLoop` figures are
  all 0. The collector leaves such a sample out of the window's event-loop figures, so no
  event-loop alert fires on a resume, and counts it in the window's `suspended: { count, totalMs }`.
  The gap is read on the clock the histogram uses (`process.hrtime`); where that clock stops while
  the machine sleeps, neither sees the sleep.
- **Why idle time, and CPU time only as a second check.** A busy loop makes the tick late too, and
  must stay event-loop delay. libuv counts a loop waiting for I/O as idle and a running callback as
  busy, on the wall clock: a process stopped while it waits is idle all through the stop, while a
  busy loop, a blocking synchronous call (`execSync`, `Atomics.wait`, a slow `readFileSync`) or a
  loop starved of CPU on a crowded or throttled host is busy. CPU time alone cannot tell a stop from
  the last two: a busy loop under a container CPU limit uses little CPU as well. On Windows,
  though, libuv's idle time counted a busy callback as idle, so the CPU check is what keeps a busy
  loop there from reading as a suspension, unless that loop was also starved of CPU.
- **What it misses.** A stop shorter than the bound (under 5 s at the default interval; lower
  `PHARN_NODE_DIAGNOSTICS_INTERVAL_MS` to lower it, down to 1 s) still shows as event-loop delay. So does a process
  stopped while a callback runs (a debugger paused at a breakpoint, or a stop that lands in the
  middle of a request): its loop was busy when it stopped. The other way round, a process the host
  does not schedule for longer than the bound while its loop waits for I/O shows as a suspension:
  it was not running, but its requests waited.

## 10. A regression tied to a commit

- **Advisory, never proof.** `collector.regression` (docs/API.md "Commit comparison") says that a
  measure rose between the previous commit and the running one. How often a real deploy moves
  these numbers with no code cause is not known, so the report is advisory: it goes to no alert
  sink and fires nothing.
- **A regression names a commit, not a line.** It says the change was seen once that commit ran.
  It does not say which change in the commit, which function or which line caused it, nor that the
  commit's code caused it at all.
- **Other causes look the same.** Each of these can look like a regression, or hide one:
  - a different **traffic mix**: more requests to a slow route, larger payloads, another time of
    day or a batch job running beside the deploy;
  - **cold caches**: a fresh process starts with empty in-process caches, a cold JIT and unwarmed
    connection pools, and its first windows run slower and with a smaller heap than they will later;
  - a **noisy neighbour**: another process or container on the same host taking CPU or memory
    bandwidth, or a CPU limit that changed with the deploy.
- **Thresholds.** A measure is compared only when each commit has at least 20 windows for it;
  below that the verdict is `not-enough-data`, never `no-regression`. It is a regression only when
  the running commit's median is at least 25 % above the previous commit's and at least 5 ms higher
  (event-loop p99) or 16 MiB higher (heap after GC). A smaller rise is reported as
  `no-regression`, and a commit's first minutes are compared as they are, cold caches included.
- **"Heap after GC" is approximate.** The agent does not record the heap right after a collection.
  The measure is the heap used at the last sample of each window in which a GC ran, which mixes in
  what was allocated since that GC.
- **Request time per route, only where there is a template.** Each window keeps the median request
  time of every `route` template its spans carry, and the report compares those medians per template
  by the same rule: at least 20 windows with a request of that template on each commit, and a median
  at least 25 % and at least 5 ms higher. Event-loop p99 and heap after GC stay process-wide.
  - **Requests without a template are not compared.** The raw request path holds ids and Pharn Node Diagnostics does
    not guess a template from it, so without a framework integration (section 3) there is no route in
    the report.
  - **A fast route can double unseen.** With a median of a few ms, twice as slow is still under the
    5 ms floor, and the verdict is `no-regression`.
  - **The value is a median of window medians**, not the median of all requests: a window with one
    request weighs as much as one with thousands, and slow outliers (a p99) do not show.
  - **A route needs traffic in 20 windows, not 20 requests.** The routes below that, on either commit,
    are counted in `routes.notEnoughData` and not named. A route only one commit serves is one of
    them.
  - **Bounded.** A window lists the first 64 templates it sees, and takes each median over the first
    256 durations of the template. Requests of further templates are counted in `routes.dropped`.
  - **Different handlers can share a template.** The mount path of a mounted Express router is left out
    (section 3), so `/:id` under two mounts is compared as one route, and so are the methods of one
    template (`GET` and `POST /orders`). A changed mix of them can look like a regression.
  - **An aborted request counts** with the time until it was closed.
  - **Only the followed process counts** (section 2). Spans of an agent too old to write a `pid`
    are all credited to the commit of the process the run follows.
- **Only what the collector still holds.** Both commits must still be in the collector's window
  buffer (`capacity` windows, restored from `persist` after a restart). Once the running commit has
  filled the buffer, the previous commit's windows are gone and there is nothing to compare.
  `pharn-node-diagnostics serve` reads one process, so it has a previous commit only when `--persist <file>` (or
  `PHARN_NODE_DIAGNOSTICS_PERSIST`) kept that commit's windows across the restart. A rollback to an earlier commit
  compares it with the commit it replaced, and its windows from before include its earlier run.
