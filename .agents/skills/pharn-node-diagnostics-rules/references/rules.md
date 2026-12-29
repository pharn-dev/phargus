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
The optional isolated-vm peer must be installed for the target Node version. Missing
peer, compile errors, timeouts and ok: false results are failed executions, not zero
findings. Close the runner after replay. Built-in eventLoopLagRule, gcPauseShareRule
and heapGrowthRule are available; heapGrowthRule detects rising heap, not a proven leak.

Deliver the rule, rationale, replay results on both datasets, and how to activate it.
Keep findings faithful to observable signals rather than declaring unproven causes.
