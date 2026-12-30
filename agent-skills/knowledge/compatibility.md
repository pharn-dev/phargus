# Tested Pharn Node Diagnostics contract

Tested against [pharn-dev/pharn-node-diagnostics](https://github.com/pharn-dev/pharn-node-diagnostics) version
0.10.0 (tagged v0.10.0 when it is released), on Node >=22.18.0. 0.10.0 is the first version published under the
package name pharn-node-diagnostics. The helpers accept installed versions >=0.10.0 <0.11.0; a later
0.10.x patch is accepted without having been tested here.

Install 0.10.x in the application from the first source that has it: npm, the newest v0.10.x tag, or
the main branch built from source. The pharn-node-diagnostics-setup skill has the commands. When
that skill is not installed, read them in
https://github.com/pharn-dev/pharn-node-diagnostics/blob/main/agent-skills/knowledge/setup.md. The
tools take --project pointing to that application and optionally --pharn-node-diagnostics-package
for an explicitly installed package alias.
Resolve modules there, not in the skill checkout. Doctor resolves exports without
importing pharn-node-diagnostics/agent.

Pharn Node Diagnostics exports eleven subpaths: agent, collector, analyzer, dashboard, plugin-runner,
otel, express, fastify, hono, nestjs and nextjs (the tools use the first six), plus the `pharn-node-diagnostics` CLI (`npx pharn-node-diagnostics serve`).
Importing pharn-node-diagnostics/agent starts monitoring the importing process (on the main
thread only; worker threads are skipped). Use it only in the application being observed;
importing it in a helper does not attach to another PID.

- Agent: auto-starts samplers, HTTP tracing and uncaught/rejection error recording;
  exports captureError, currentTraceId, runWithTrace, takeHeapSnapshot,
  sampleAllocations, sampleHeapSpaces, createDeoptParser and PharnNodeDiagnosticsPermissionError.
- Collector: createCollector({ windowMs, capacity, alerts?, sinks?, onSinkError?,
  onIgnored?, symbolizeErrorFrames?, rules?, onRuleError? }), where each of `rules` is
  { id, run(windows) }; consume(source), subscribe(listener),
  windows.snapshot(), spans.snapshot(), alerts.snapshot(), close(); sink factories
  createFileSink, createWebhookSink, createStdoutSink; createNdjsonDecoder,
  createAlertEvaluator, validateAlertRules, errorSignature, groupErrors.
- Dashboard: createDashboardServer({ collector, host, port, token?, allowedHosts? }); close().
- Analyzer: summarizeHeapSnapshot(path), diffHeapSnapshots(before, after),
  createErrorFrameSymbolizer({ repoRoot }), addNextServerSourceMapsToTraces.
- Plugin runner: createPluginRunner(), loadRulesDirectory(dir), runRules(runner, rules, windows).
- Next.js: reportNextError(error, request, context), for the app's onRequestError hook.

Nothing connects to a remote address unless the user names one: an OTLP endpoint or a webhook sink.
OTEL_EXPORTER_OTLP_ENDPOINT in the environment of `pharn-node-diagnostics serve` names one too, also
when it was set for the app.

The agent never starts a server and never opens network connections. There is no snapshot,
profiler or metrics REST API. The dashboard offers GET /events (SSE), not an MCP endpoint.
Incoming HTTP/HTTPS requests and the HTTP/HTTPS requests the app sends are traced; database
calls, queue jobs and HTTP/2 have no separate spans. Worker and process boundaries require explicit trace
propagation.

isolated-vm 6.x is an optional peer dependency needed only for sandbox rules. Allocation
sampling, heap-space sampling and snapshots are library operations inside the monitored
process. createDeoptParser parses supplied node --trace-deopt output; it does not capture it.
`pharn-node-diagnostics serve` reads that output itself when the app it is piped from runs with the
flag, and lists the functions in its windows (`deopts`) and in the dashboard.

Runtime checks establish version and required exports, not the source commit of an
installed package. The report says sourceCommitVerified: false and names the tested
version and tag. The integration suite tests these skills against the source tree they were
built from.
