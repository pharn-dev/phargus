# Bundled tools

Find the absolute directory containing the loaded SKILL.md and invoke its
scripts/pharn-node-diagnostics.mjs with Node. All resource paths are relative to that skill directory;
the application working directory is a separate --project argument. No tool setup or
npm install is needed in an installed skill.

Examples below use /skill and /app placeholders. Replace them with actual absolute
paths, quote paths containing spaces and use the user's existing package alias if any.

```bash
node /skill/scripts/pharn-node-diagnostics.mjs doctor --project /app
node /skill/scripts/pharn-node-diagnostics.mjs capture --file /app/.pharn-node-diagnostics/raw.ndjson --out /app/.pharn-node-diagnostics/baseline --conditions /app/.pharn-node-diagnostics/conditions.json
node /skill/scripts/pharn-node-diagnostics.mjs capture --url http://127.0.0.1:7070/events --out /app/.pharn-node-diagnostics/live --duration-ms 30000
node /skill/scripts/pharn-node-diagnostics.mjs summarize --file /app/.pharn-node-diagnostics/baseline/events.ndjson --manifest /app/.pharn-node-diagnostics/baseline/manifest.json
node /skill/scripts/pharn-node-diagnostics.mjs compare --before /app/.pharn-node-diagnostics/before/events.ndjson --before-manifest /app/.pharn-node-diagnostics/before/manifest.json --after /app/.pharn-node-diagnostics/after/events.ndjson --after-manifest /app/.pharn-node-diagnostics/after/manifest.json
node /skill/scripts/pharn-node-diagnostics.mjs heap --project /app --file /captures/first.heapsnapshot
node /skill/scripts/pharn-node-diagnostics.mjs heap --project /app --before /captures/first.heapsnapshot --after /captures/second.heapsnapshot
node /skill/scripts/pharn-node-diagnostics.mjs rules --project /app --file /captures/windows.ndjson --mode alerts --rules /app/alerts.json
node /skill/scripts/pharn-node-diagnostics.mjs rules --project /app --file /captures/windows.ndjson --mode sandbox --rules /app/diagnostic-rules
```

Use --token-env PHARN_NODE_DIAGNOSTICS_DASHBOARD_TOKEN to supply bearer authentication from that
environment variable. Never put the value in a command, report or checked-in file.
Capture refuses redirects. Prefer loopback or the user's authenticated tunnel for
remote dashboards; non-loopback --host or any non-loopback --allowed-host requires a
Pharn Node Diagnostics dashboard token of at least 16 characters.

Capture reserves events.ndjson and manifest.json in --out, without overwriting prior
measurements. A capture that fails before its first event removes both files, so a retry
into the same --out works; its error names the cause, such as ECONNREFUSED, ENOTFOUND or
unexpected redirect. File reads by capture --file, summarize and compare have no event-count
cap unless --max-events is given. Live capture stops at 30 seconds or 10,000 events by
default; for a high-rate service pass a larger --max-events or a shorter --duration-ms.
Truncation is reported, and a truncated capture makes compare inconclusive.
A leading UTF-8 byte order mark is ignored. A line over 1 MiB counts as one invalid record
and reading continues after it; SSE responses have a 64 MiB cap. --allow-logs allows
unrelated log lines, including JSON logs such as winston or pino lines, while continuing to
report malformed Pharn Node Diagnostics records: a JSON object with a numeric timestamp or start, an object
eventLoop, type "span", type "header" with a numeric pid or commitIgnored, type "error" with
an agent origin (uncaught, rejection, handled) or a frames array, a string ruleId, kind "new-since-commit", or a Pharn Node Diagnostics
event envelope, and recognizable truncated Pharn Node Diagnostics JSON. A log line whose only Pharn Node Diagnostics-like
field is type "error" or "header" is a log. An "error" or "header" event envelope is Pharn Node Diagnostics
data only when its data would be on a line of its own: {"event":"error","data":{"msg":"db
timeout"}} and {"event":"header","data":{"pid":1}} are logs. A line cut mid-write is truncated
Pharn Node Diagnostics JSON by its keys; an "event" key counts unless its value is "error" or "header".
A capture manifest whose quality.invalidRecords or
quality.ignoredLogs, or events when present, is not a non-negative integer is refused.
summarize and compare count the event envelopes they read, a window listing several errors
once; when that differs from the manifest's events, such as after a removed line,
quality.eventCountMismatch reports { manifest, read }, the evidence problem 'event count
differs from capture manifest' is added and compare is inconclusive. A manifest without
events, or a read that --max-events cut short (reported as truncated), is not checked.
Collection fails on corrupt data in both file and --follow modes.
Invalid records are not zeros. rules buffers its input, so replay keeps a 10,000-event
default that rules --max-events raises. rules does not apply --allow-logs, and its refusal
names the cause: invalid lines, the event cap (raise it with --max-events), or raw records
the collector skipped (other-process when the file holds more than one pid, such as a
restart appending to it, malformed or foreign); replay one process at a time. Raw errors
without samples replay over errors-only windows (count 0), whose eventLoop, memory, gc and
backpressure fields are zeros nothing measured: a rule result on them is not a measurement.
Raw errors next to aggregated windows are refused, as raw samples are: no window would
count them.

Summarize and compare need no installed Pharn Node Diagnostics. doctor, collect, heap and rules load
the target application's tested Pharn Node Diagnostics installation. Every result is JSON with
schemaVersion: 1; logs/errors are stderr; execution failure has a nonzero exit code.
Results go to stdout: when the user names a result file, redirect to exactly that path,
resolving a relative name against the application directory. The .pharn-node-diagnostics/ paths above
are capture locations, not result destinations.
An inconclusive comparison is a valid result, not a command failure.

Doctor lists script names, the six subpath exports the tools use (agent, collector, analyzer,
dashboard, plugin-runner, otel) and the known agent configuration fields, without
echoing inline script credentials or arbitrary config values. application.type is module or
commonjs; from pharn-node-diagnostics.config.json it reports output as a string, outputMaxBytes as a
non-negative integer, intervalMs and queueBound as positive integers, spanBuffer as an
integer 0..65536, and enabled and errorMessages as booleans, leaving out any other value.
Script names and output are cut to 200 characters followed by …. When only
pharn-node-diagnostics.config.js exists, config is { file: pharn-node-diagnostics.config.js, read: false }: neither
doctor nor Pharn Node Diagnostics 0.3+ runs it. Inspect the application's own package.json locally when
selecting its start command.

Raw sample interval precedence: explicit --interval-ms, then the intervalMs a capture
recorded in its manifest, then declared conditions intervalMs, then 1000.
coverage.samplingIntervalSource reports flag, manifest, conditions or default.
compare derives each side from its own manifest unless --interval-ms is passed.
That precedence applies to capture, summarize and compare. --interval-ms also applies to
collect and rules, which read no manifest or conditions and default to 1000. Their results
carry sampling: intervalMs, source (flag or default) and observedIntervalMs, the median
spacing of the first 1,000 raw samples. When observedIntervalMs differs from intervalMs by more
than 5%, check the agent's configured interval (PHARN_NODE_DIAGNOSTICS_INTERVAL_MS, default 1000). If it
differs from intervalMs, gaps and stalls are miscounted: run again with --interval-ms set to
it. Long stalls also widen the spacing, so never take --interval-ms from observedIntervalMs
alone. Smaller differences are timer jitter.
--window-ms selects replay/collector aggregation, default 1000.
Capture conditions are user-supplied JSON, not an environment dump. Comparison expects
workload, concurrency, requests, warmupMs, durationMs, nodeVersion, machine, intervalMs
and windowMs to match. Actual duration and sample coverage must agree within 5%; the helper
also checks them against the declared duration and sampling interval. Record revision/config
labels too to explain the intended change. Summaries reject mixed sample/window input,
align request metrics with runtime coverage, fold hotspots from both raw samples and
collector windows, and report observed commits, the first 10 new-since-commit alerts and
the last regression report, error counts/origins/classes and
observedAbortedRequests (errors.byOrigin and errors.classes cover errors.itemized of
errors.count: every raw error line, but only the first 10 a window lists); requests reports excluded spans and their separate overall period.
requests.routes lists up to 20 method+path entries (count, p50Ns, p99Ns, maxNs,
serverErrors) from the same selected spans, ordered by count then p99Ns;
requests.distinctRoutes counts the selected pairs, so truncation is visible. Past 10,000
tracked pairs, later pairs are counted in one (other) route, requests.routesFolded is true
and requests.distinctRoutes is a lower bound.

collect --project /app --file /app/.pharn-node-diagnostics/raw.ndjson --follow serves the collector and
dashboard until SIGINT/SIGTERM, forwarding raw headers, samples, spans and errors into the
collector. --duration-ms bounds a diagnostic run; --port 0 selects an ephemeral test port.
The ready event on stderr contains the URL. --rules loads collector alert JSON, an array. It is
not the file that `pharn-node-diagnostics serve --rules` takes, which the
pharn-node-diagnostics-rules skill describes. --sinks
loads a JSON array of file/webhook alert sink configs and instantiates Pharn Node Diagnostics sink
factories (stdout is refused). --allowed-host NAME, repeatable, lets the dashboard answer a
proxy's Host name (non-loopback names require a >=16-character token via --token-env).
The result lists sink types/names, sinkErrors and allowedHosts, never sink paths or URLs.
ignoredRecords counts records the collector skipped by reason (other-process, malformed,
foreign); they are missing from the windows, and stderr has a records-ignored event the
first time each reason occurs. The collector follows the first pid on the stream, so a
restart appending to the followed file shows as other-process: restart collect with it.
Its quality reports gaps, stalled samples, suspended samples and loss as summarize does,
over the followed process's records read before the run stopped. --follow continues across the agent's
rotation: it finishes the renamed `<file>.1`, then reads the new file from its start. A
truncated file, a second rotation before the renamed file was read, a removed file, or a file
replaced without a rotation (no `<file>.1`) ends the run with an error; start a fresh
collection.
