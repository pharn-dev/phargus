# Verify a change

Capture before/after under the same workload, concurrency, request count, warmup,
measurement duration, Node version, machine/resource limits, sampling and aggregation.
Record these conditions in both manifests. Keep a baseline before changing code; a
post-change trace alone cannot establish improvement.

Declare each value as JSON of this type: workload and nodeVersion are non-blank strings;
machine is a non-blank string or a non-empty object whose values are non-blank strings
or numbers (for example CPU and memory limits);
concurrency, requests and warmupMs are integers of 0 or more; durationMs, intervalMs and
windowMs are integers of 1 or more. compare reports any other value, such as null, "" or
"100", as `before: invalid condition: <key>` or `after: invalid condition: <key>`, and
the comparison is inconclusive even when both sides declare the same value.

Use compare with both manifests. A smaller observed latency under a different request
rate is not a controlled comparison. Missing conditions, missing metrics, dropped data
(including dropped handled errors), counter resets, gaps, process suspensions
(`quality.suspendedSamples`), raw samples of one recording from more than one process
(`pids`, such as a restart under a new pid appending to the file) or truncation result
in an inconclusive comparison. Before and after from different processes, one each, are
comparable. A late sample explained by its own stall (`quality.stalledSamples`) is not a
gap and does not make the comparison inconclusive, whereas a paused container or laptop
sleep (`quality.suspendedSamples`) invalidates a controlled timing comparison. Live capture
stops at 10,000 events by default, so for a high-rate service pass a larger --max-events
or a shorter --duration-ms. SSE also has unknown loss, so use raw capture for a definitive
before/after verification.

When comparable, evaluate differences against the stated goal, and inspect collateral
changes in RSS, heap, GC, backpressure, aborted requests and recorded errors. The helper
reports deltas; it does not invent a universal performance threshold or turn a noisy
single run into statistical proof. Repeat a representative measurement if variability can
change the conclusion.

Zero baselines have no defined percentage change: report the absolute difference.
maxSampleP99Ns is not a global percentile. Request duration percentiles apply only to
captured spans. Compare the same metric definition and units on each side.

Return before/after values, conditions, evidence quality, verdict (improved, regressed,
unchanged or inconclusive), collateral effects and the experiment needed if unresolved.
Keep both data artifacts so the developer can reproduce the conclusion.

The compare helper checks the actual runtime duration against both the other recording
and declared durationMs. Raw sample count times the helper's sampling interval, plus
quality.stalledMs and quality.suspendedMs, must also cover the declared duration and match
the other recording, and the declared intervalMs must match the interval used by the
helper, as must the median observed sample spacing. A relative tolerance of 5% permits
minor scheduling jitter; larger differences or materially different sample counts produce
an inconclusive result. Identical copied condition files do not establish comparable
recorded coverage. Request evidence outside the runtime period is reported and makes a
controlled comparison inconclusive.
