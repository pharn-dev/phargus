# Author and replay diagnostic rules

Use a collector AlertRule for a single aggregated metric threshold. JSON fields:
id, metric, comparison (> or >=), threshold (nonnegative integer), forWindows (>=1).
Threshold units follow the metric: nanoseconds, bytes or counts. Supported paths:
eventLoop.max/p99/mean; memory.heapUsedLast/heapUsedMax/rssLast/rssMax;
gc.count/totalPause/maxPause; backpressure.events/totalStall/maxStall.

```json
[
  {
    "id": "sustained-lag",
    "metric": "eventLoop.max",
    "comparison": ">",
    "threshold": 50000000,
    "forWindows": 3
  }
]
```

The evaluator emits firing once when enough successive adjacent windows breach, then
resolved on the first nonbreaching window. Equality differs for > and >=. In Pharn Node Diagnostics
0.3+, `forWindows` requires adjacent windows (`window.start === previous.end`): a gap
between windows resets the consecutive breach counter instead of bridging across a hole.
`rules` results, in both modes, carry a quality block (gaps, stalledSamples, stalledMs,
suspendedSamples, suspendedMs, invalidRecords, ignoredLogs, truncated and loss), counted
as summarize counts it. With quality.gaps above 0, a `forWindows > 1` rule resets at the
gap and will not fire until enough adjacent breaching windows follow; check continuity
when explaining why a rule fired or did not fire. Raw samples are judged at --interval-ms
(default 1000).

Replay the rule on separate normal and incident data with rules --mode alerts. Choose
a threshold from the symptom and observed normal range, not from an arbitrary default.
Inspect alert timing, resolution and false alarms before wiring the JSON into
createCollector({ windowMs, capacity, alerts: rules }). Agent config does not configure
collector alerts. --rules on the collect helper loads that collector JSON, and
`npx pharn-node-diagnostics serve --alert '<metric><op><threshold>[:<windows>]'` (for example
`--alert 'eventLoop.p99>50ms:3'`) adds quick CLI threshold rules without a JSON file.

Alerts without a sink stay in the collector's ring buffer and the dashboard; nobody is
notified. Deliver them with `createCollector({ ..., alerts, sinks, onSinkError })`, where
each element of `sinks` is a ready `AlertSink` built with a sink factory from
`pharn-node-diagnostics/collector`: `createFileSink({ path, name?, onError? })` (append NDJSON),
`createWebhookSink({ url, name?, headers?, timeoutMs?, retries?, backoffMs?, maxInFlight?,
closeTimeoutMs?, onError? })` (POST JSON; credentials belong in `headers`, never in `url`),
or `createStdoutSink({ name?, onError? })`. Raw `{ type: ... }` config objects are
rejected by `createCollector` in Pharn Node Diagnostics 0.3+. The collect helper still takes `--sinks`
pointing at a JSON array of file or webhook sink configs and constructs the factories for
you (it refuses stdout because its own result is JSON on stdout). Sink failures appear on
stderr and as `sinkErrors`. Keep webhook URLs and auth headers out of version control; the
helper never echoes them. Include the sink in the activation recipe and confirm one
delivered alert before relying on it.

Pharn Node Diagnostics 0.4+ also raises a "new since this commit" alert (`kind: "new-since-commit"`) on its
own: no rule or option turns it on or off. It fires once per error signature that appears
on a commit after the commit has served 100 requests and is not among the signatures kept for
the previous commit, and goes to every sink, the webhook included. The collector keeps at most
1,000 signatures per commit: a signature past that limit may raise no alert, or be reported as
new on the next commit although it was seen before. It names the signature, class and
both commits, never the message or a path. Code that reads `ruleId`, `metric`, `threshold`
or `observed` must check `'kind' in alert` first. A webhook or file consumer written for
threshold alerts must accept it too. `collector.regression` (median event-loop p99 and heap
after GC, previous commit against current) is advisory and goes to no sink: it reaches only
the `regression` listener and the dashboard.

The OTLP exporters (`pharn-node-diagnostics/otel`) retry by default from Pharn Node Diagnostics 0.4
(`retries: 2`, `backoffMs: 1000`, doubled with jitter; a `Retry-After` header replaces the
wait) after a 429, 502, 503, 504, network error or timeout. A retry after a timeout, 502 or
504 can deliver a batch twice, and a delta-temporality metric is then counted twice; pass
`retries: 0` for the old at-most-once behaviour. A 2xx answer with a populated
`partialSuccess` is not retried and is counted in `partialBatches` and `rejectedItems`
rather than `exportedItems`.

Use sandbox rules for multi-metric or trend logic. Each .js file in the rule directory
is a FUNCTION BODY with windows in scope; return an array of { windowStart, message }.
Do not export a module, use require/import, or evaluate the source in the host.

```js
const findings = [];
for (const w of windows) {
  if (w.eventLoop.max > 50000000 && w.gc.totalPause > 10000000) {
    findings.push({ windowStart: w.start, message: 'Lag coincided with GC activity' });
  }
}
return findings;
```

Rules run in Pharn Node Diagnostics' child-process isolated-vm sandbox with memory/time/result caps.
The optional isolated-vm peer must be installed: `npm install isolated-vm@6`. Name the version,
since 7 needs Node 24 and is outside the range the package accepts. Missing
peer, compile errors, timeouts and ok: false results are failed executions, not zero
findings. Close the runner after replay. eventLoopLagRule, gcPauseShareRule and
heapGrowthRule build the bundled rules listed below; heapGrowthRule detects rising heap, not
a proven leak.

## Turn a rule on in serve

`serve --rules` runs a rule on the windows of a live app and raises its findings as alerts:

```bash
npm install isolated-vm@6
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --rules bundled.json --rules lag-with-gc.js
```

The agent has to write to stdout here. Leave PHARN_NODE_DIAGNOSTICS_OUTPUT and the config key
`output` unset, also when the setup used a file: with a file output `serve` gets no windows, so no
rule or --alert fires, and nothing warns about it.

A .js file is one rule: the same function body the sandbox replay ran, with the file name as its
id. A .json file sets up bundled rules, as an object from rule id to parameters:

```json
{ "pharn-node-diagnostics/event-loop-lag": { "thresholdNs": 50000000, "windows": 3 } }
```

| Bundled rule                            | Parameters (integers, optional)      | Defaults     |
| --------------------------------------- | ------------------------------------ | ------------ |
| `pharn-node-diagnostics/event-loop-lag` | `thresholdNs`, `windows` (1 or more) | 100000000, 3 |
| `pharn-node-diagnostics/heap-growth`    | `windows` (2 or more)                | 3            |
| `pharn-node-diagnostics/gc-pause-share` | `thresholdPerMille` (0 to 1000)      | 100          |

Three commands have a --rules option, and each takes something else:

| Command                                 | What --rules takes                                               |
| --------------------------------------- | ---------------------------------------------------------------- |
| `pharn-node-diagnostics serve`          | One .js rule, or one .json object of bundled rules. Repeatable.  |
| helper `collect`, `rules --mode alerts` | One .json array of AlertRule objects: the alert JSON at the top. |
| helper `rules --mode sandbox`           | A directory of .js rules.                                        |

The two JSON formats are not interchangeable. `serve` exits 2 on the alert array ("must hold an
object from bundled rule id to parameters"), and the helper refuses the object ("alert rules must
be an array"). To use a threshold from the alert JSON with `serve`, write it as --alert.

Choose --alert for one metric over a threshold: it needs no isolated-vm. Choose a bundled rule for
a rising heap or for the share of time GC pauses take, and a .js rule for logic over several
metrics.

- Set windowStart to the newest window a finding covers. A finding that keeps naming an old
  window reads as nothing new, and the alert resolves while the problem goes on.
- A rule that fails 3 times in a row is off until a restart. A file that cannot be used, a
  missing isolated-vm or a rule id given twice exits 2 before anything is served.
- `serve` reports findings on stderr and in the dashboard only. To send them to a file or a
  webhook, give createCollector `rules` and `sinks` in the user's own code. A rule there is a
  function over the windows, not a file:

```js
const runner = createPluginRunner(); // from pharn-node-diagnostics/plugin-runner
const { id, source } = eventLoopLagRule({ thresholdNs: 50000000, windows: 3 });
const collector = createCollector({
  windowMs: 1000,
  capacity: 300,
  rules: [{ id, run: (windows) => runner.run(source, windows) }],
  onRuleError: (error) => console.error(error),
  sinks: [createFileSink({ path: '/absolute/app/alerts.ndjson' })],
});
// At shutdown: await collector.close(), then await runner.close().
```

For a rule of your own, `id` is any unique name and `source` the text of the .js file.

### Replay a bundled rule

The helper replays alert JSON and .js rules. A bundled rule is replayed by `serve`, from raw agent
NDJSON (the records of a helper capture, events.ndjson, are skipped):

A rule sees at most the newest 300 windows. Split a longer recording first, at line ends, into pieces
of at most 300 windows, and replay each. Let neighbouring pieces overlap by at least the rule's
`windows`, or a condition that crosses the cut is missed. Do this whatever the counters say: they
count windows that no run saw, not conditions that no run saw whole.

```bash
OTEL_EXPORTER_OTLP_ENDPOINT= npx pharn-node-diagnostics serve --port 0 --rules bundled.json raw.ndjson
```

The empty variable keeps an endpoint set for the app from receiving the old data again. `serve`
keeps running after the file ends: wait for `input ended` and the `counts:` line on stderr, read
the alerts above them, then stop it. No alert means a clean recording only when these are 0:

| Counter                                | Above 0 means                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `collector.ruleSkippedWindows`         | No run saw some windows: the recording, or a piece of it, is longer than 300 windows.                                                |
| `collector.ignored`                    | Records were skipped. Usually the app restarted: only the first pid is followed, so split the recording by pid and replay each part. |
| `collector.ruleFailed`                 | The rule failed, so it judged nothing in that run.                                                                                   |
| `decoder.invalid`, `decoder.oversized` | Lines could not be read, and their samples are missing.                                                                              |

`decoder.foreign` counts lines that are no agent records: ordinary log lines are fine, but a file
with nothing else was not judged at all.

## Deliver the rule

Deliver the rule, rationale, replay results on both datasets, and how to activate it.
Keep findings faithful to observable signals rather than declaring unproven causes.
