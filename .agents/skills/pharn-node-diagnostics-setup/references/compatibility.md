# Tested Pharn Node Diagnostics contract

Tested against [pharn-dev/pharn-node-diagnostics](https://github.com/pharn-dev/pharn-node-diagnostics) version
0.9.0 (release tag v0.9.0), on Node >=22.18.0. 0.9.0 is the first version under the package name
pharn-node-diagnostics. The helpers accept installed versions >=0.9.0 <0.10.0; a later 0.9.x
patch is accepted without having been tested here.

Install the tested release from npm in the application:
npm install pharn-node-diagnostics@0.9.0. Without registry access, build the tag from
source (see setup) and install its tarball. The tools take --project pointing to that
application and optionally --pharn-node-diagnostics-package for an explicitly installed package alias.
Resolve modules there, not in the skill checkout. Doctor resolves exports without
importing pharn-node-diagnostics/agent.

Pharn Node Diagnostics exports twelve subpaths: agent, collector, analyzer, dashboard, plugin-runner,
otel, pharn, observatory, express, fastify, hono and nestjs (the tools use the first seven), plus the `pharn-node-diagnostics` CLI (`npx pharn-node-diagnostics serve`).
Importing pharn-node-diagnostics/agent starts monitoring the importing process (on the main
thread only; worker threads are skipped). Use it only in the application being observed;
importing it in a helper does not attach to another PID.

- Agent: auto-starts samplers, HTTP tracing and uncaught/rejection error recording;
  exports captureError, currentTraceId, runWithTrace, takeHeapSnapshot,
  sampleAllocations, sampleHeapSpaces, createDeoptParser and PharnNodeDiagnosticsPermissionError.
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
  PHARN_NODE_DIAGNOSTICS_PHARN_KEY (or an explicit key).

The agent never starts a server and never opens network connections. There is no snapshot,
profiler or metrics REST API. The dashboard offers GET /events (SSE), not an MCP endpoint.
Incoming HTTP/HTTPS requests and the HTTP/HTTPS requests the app sends are traced; database
calls, queue jobs and HTTP/2 have no separate spans. Worker and process boundaries require explicit trace
propagation.

isolated-vm is an optional peer dependency needed only for sandbox rules. Allocation
sampling, heap-space sampling and snapshots are library operations inside the monitored
process. createDeoptParser parses supplied node --trace-deopt output; it does not capture it.

Runtime checks establish version and required exports, not the source commit of an
installed package. The report says sourceCommitVerified: false and names the tested
version and tag; the release integration suite establishes compatibility with
the tagged source separately.
