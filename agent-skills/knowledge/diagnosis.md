# Diagnose a runtime incident

First establish the affected process, symptom, time interval, source and expected
workload. Read the available data with summarize. Carry the quality fields (including
gaps, stalledSamples, suspendedSamples, loss and truncation) into the diagnosis. If
there are no observations, return an explicit insufficient-evidence result and a concrete
capture command; do not invent a root cause or make speculative edits.

Compare affected and normal periods under similar traffic. Correlate event-loop max,
max sample p99, observed request duration, aborted requests, recorded errors, GC activity,
memory trajectory, backpressure and observed commits. These indicate where to investigate;
they do not prove which function consumed CPU or which database call was slow. Pharn Node Diagnostics
has no CPU profiler or database spans; outgoing HTTP requests have spans.

- Lag and request-duration increases with GC pauses: investigate allocation pressure,
  compare raw GC kinds and memory after GC, then sample allocations if justified.
- Lag increases without a matching GC signal: inspect synchronous work in plausible
  handlers and test a bounded workload; Pharn Node Diagnostics metrics alone do not locate a CPU stack.
  Check `quality.suspendedSamples`: a paused container or laptop sleep reports
  `suspendedMs` instead of an event-loop stall.
  When a hot function costs more than it should, or its cost varies, a bounded reproduction with
  `node --trace-deopt` piped into `pharn-node-diagnostics serve` shows in the windows' `deopts`
  which functions V8 stopped running as optimized code, and why. That is a lead, not a measure
  of where CPU time went. The agent has to write to stdout for it.
- Request duration rises without lag (or `observedAbortedRequests` rises): examine
  application-level waiting, client timeouts and downstream dependencies; request-level
  spans cannot divide the wait into database/network components. Spans with `kind: "client"`
  time the HTTP requests the app sent, up to the response headers; the summary only counts them,
  so read them in the recording. They name no service by default: repeat the measurement with
  PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1 to record host and path. They can name customers and
  internal services, so tell the user before sharing that recording. To follow a slow request
  into another service that reads `traceparent`, name its host in
  PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS, without a port or path: an invalid entry disables the
  whole agent. In an app with an OpenTelemetry tracer provider neither setting helps by default:
  the agent writes no request spans and never adds `traceparent`. Read the SDK's own traces there.
  PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1 brings the agent's spans back, but not the header.
- Errors (`counts.errors`, `errors.byOrigin`, `errors.classes`, `window.errors`): from
  windows, origins and classes cover only `errors.itemized` of `errors.count` (the first 10
  per window), so read them as a partial breakdown when the two differ. Correlate error `traceId` with slow, 5xx or aborted HTTP spans, inspect `signature`
  and `signatureFlags` (which flag unstable/unmapped frames), and note `commits` from
  header/window records. If frames are unmapped minified positions, point the collector
  at `--repo-root` (`createErrorFrameSymbolizer`) to map them through source maps.
- Backpressure increases: inspect `hotspots` (collector windows keep the top 5 per
  window; retrieve raw NDJSON if complete per-sample call sites are needed), identify the
  stream writer and inspect write/drain handling. A site indicates a write stall, not a
  proven bottleneck.
- A deploy is suspected: a `regression` report (Pharn Node Diagnostics 0.4+, SSE `event: regression`,
  summary `regression`) compares the median event-loop p99 and heap after GC of the
  running commit with the previous one. It is advisory: `not-enough-data` until both
  commits have 20 windows, and `regression` needs a rise of 25 % and 5 ms (p99) or 16 MiB
  (heap). A commit is where a change was seen, not proof that its code caused it; traffic
  shifts between commits too. `newSinceCommit` names error signatures seen on the new
  commit and not kept for the previous one (one earlier commit only, at most 1,000
  signatures each). `memory: "since-start"` means no persistence is set, so the history
  starts when the collector started.
- RSS rises: separate heap from external/arrayBuffers using raw data before calling it
  a JavaScript leak. Collector windows do not contain `external` or `arrayBuffers`.

Keep observations and hypotheses separate. Link each observation to a record time or
window, give plausible alternatives, and choose the smallest measurement that can
distinguish the leading hypotheses. Locate source code only when supported by a captured
site, symbolized in-app error frame or an explicitly inspected handler; never fabricate a
stack from a latency span.

The result should let a developer act: symptom/interval, concrete values with units,
quality limits, evidence-backed hypotheses and a reproducible next experiment. If the
user asks for a fix, test its causal prediction and verify the resulting measurements.
