# Tested Phargus contract

Tested against [pharn-dev/phargus](https://github.com/pharn-dev/phargus) release tag
v0.4.0 (commit ad343bc810e775da782c5893c08da42e9bd4afb4), package @pharn-dev/phargus
version 0.4.0, on Node >=22.18.0. The package is published on npm. The helpers accept
installed versions >=0.4.0 <0.5.0; 0.4.0 is the tested release, and a later 0.4.x
patch is accepted without having been tested here.

Install the tested release from npm in the application:
npm install @pharn-dev/phargus@0.4.0. Without registry access, build the tag from
source (see setup) and install its tarball. The tools take --project pointing to that
application and optionally --phargus-package for an explicitly installed package alias.
Resolve modules there, not in the skill checkout. Doctor resolves exports without
importing @pharn-dev/phargus/agent.

Phargus exports seven subpaths: agent, collector, analyzer, dashboard, plugin-runner,
otel and pharn, plus the `phargus` CLI (`npx phargus serve`).
Importing @pharn-dev/phargus/agent starts monitoring the importing process (on the main
thread only; worker threads are skipped). Use it only in the application being observed;
importing it in a helper does not attach to another PID.

- Agent: auto-starts samplers, HTTP tracing and uncaught/rejection error recording;
  exports captureError, currentTraceId, runWithTrace, takeHeapSnapshot,
  sampleAllocations, sampleHeapSpaces, createDeoptParser and PhargusPermissionError.
- Collector: createCollector({ windowMs, capacity, alerts?, sinks?, onSinkError?,
  onIgnored?, symbolizeErrorFrames? }); consume(source), subscribe(listener),
  windows.snapshot(), spans.snapshot(), alerts.snapshot(), close(); sink factories
  createFileSink, createWebhookSink, createStdoutSink; createNdjsonDecoder,
  createAlertEvaluator, validateAlertRules, errorSignature, groupErrors.
- Dashboard: createDashboardServer({ collector, host, port, token?, allowedHosts? }); close().
- Analyzer: summarizeHeapSnapshot(path), diffHeapSnapshots(before, after),
  createErrorFrameSymbolizer({ repoRoot }), mapErrorFramesInProcess,
  addNextServerSourceMapsToTraces.
- Plugin runner: createPluginRunner(), loadRulesDirectory(dir), runRules(runner, rules, windows).
- Pharn (opt-in): createPharnExporter (a collector listener), createPharnSender,
  buildPharnPayload, reportNextError. Nothing connects to pharn.dev unless the user supplies
  PHARGUS_PHARN_KEY (or an explicit key).

The agent never starts a server and never opens network connections. There is no snapshot,
profiler or metrics REST API. The dashboard offers GET /events (SSE), not an MCP endpoint.
Incoming HTTP/HTTPS requests are traced; outgoing requests, database calls, queue jobs
and HTTP/2 have no separate spans. Worker and process boundaries require explicit trace
propagation.

isolated-vm is an optional peer dependency needed only for sandbox rules. Allocation
sampling, heap-space sampling and snapshots are library operations inside the monitored
process. createDeoptParser parses supplied node --trace-deopt output; it does not capture it.

Runtime checks establish version and required exports, not the source commit of an
installed package. The report says sourceCommitVerified: false and names the tested
version, tag and commit; the release integration suite establishes compatibility with
the tagged source separately.
