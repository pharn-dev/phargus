# bench/

Two maintained harnesses that keep the agent's overhead and resource claims checkable:

- `overhead.mjs` — agent-on versus agent-off HTTP benchmark.
- `soak.mjs` — long run under load that fails on leaks.

Both use Node core only (no dependencies, like the agent). They measure the **built package**:
the targets load `pharn-node-diagnostics/agent` (or `/observatory`) through the package's own `exports` (self-reference by package
name), which is exactly what a user's `--import pharn-node-diagnostics/agent` loads. Build first:

```bash
npm ci
npm run build
```

Like `scripts/*.mjs`, these files are plain ESM JavaScript: `npm run lint` covers them,
`npm run typecheck` (which checks `.ts` only) does not.

## Overhead benchmark

```bash
node bench/overhead.mjs                       # full run, about 17 minutes
node bench/overhead.mjs --duration 3 --rounds 1 --warmup 1   # quick look, about 4 minutes
```

| Flag            | Default                                                    | Meaning                                                      |
| --------------- | ---------------------------------------------------------- | ------------------------------------------------------------ |
| `--duration`    | `5`                                                        | measured seconds per cell                                    |
| `--warmup`      | `1.5`                                                      | seconds of load before measuring                             |
| `--connections` | `32`                                                       | concurrent keep-alive connections                            |
| `--rounds`      | `3`                                                        | interleaved rounds; every number is the median across rounds |
| `--workloads`   | `trivial,promise,cpu,stream,large,outbound`                | comma list                                                   |
| `--variants`    | `none,idle,full,notrace,pipe,observatory,tracing,samplers` | comma list                                                   |
| `--out`         | a file in the OS temp directory                            | where the JSON result goes                                   |
| `--node-arg`    | none                                                       | extra Node flag for every target, repeatable                 |

**How it works.** For each cell (workload × variant × round) a fresh target process starts an
HTTP server on loopback. The harness drives it closed-loop: `--connections` keep-alive sockets,
each with one request in flight, request paths cycling over 50 values, one request in seven
carrying a W3C `traceparent`. After the warm-up the target is told to start measuring, and after
`--duration` to stop. Within a round the variants of a workload run back to back, and the variant
order rotates from round to round, so slow drift on the host does not always hit the same variant.

**Workloads**

| Workload   | Per request                                                                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `trivial`  | `res.end('ok')`                                                                                                                         |
| `promise`  | a chain of 20 `await`s, then respond (AsyncLocalStorage propagation cost)                                                               |
| `cpu`      | 20 000 integer operations, then respond                                                                                                 |
| `stream`   | 4 KiB through a `Transform` into the response with `stream/promises` `pipeline()`                                                       |
| `large`    | one `res.write()` of 256 KiB, then `res.end()`                                                                                          |
| `outbound` | four requests at once to a service in the harness, over keep-alive connections: two with `http.request`, two with `fetch`; then respond |

`large` is the workload where `write()` returns false: 256 KiB is more than the response and
socket buffers take at once, so the backpressure probe takes its stall path (a stall, then a
drain) on every request. The `bp events` column shows it; in the other workloads it stays at 0.

`outbound` is the workload with client spans: with tracing on, each request records five spans instead of
one, so the span buffer drops most of them at these rates, as it does the others. Its service is
`lib/intake.mjs` in the harness, and every target runs with `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS=127.0.0.1`, so the
agent also adds the header. The cell fails when the service gets no request. The harness spends CPU on
answering, so compare CPU µs/req, not rps.

**Variants**

| Variant       | What is loaded                                                                                                                                           |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`        | nothing: the baseline                                                                                                                                    |
| `idle`        | `--import pharn-node-diagnostics/agent` with `PHARN_NODE_DIAGNOSTICS_ENABLED=false`: installed, switched off by config                                   |
| `full`        | `--import pharn-node-diagnostics/agent` with its defaults: tracing and every sampler, NDJSON to stdout (a file)                                          |
| `notrace`     | `--import pharn-node-diagnostics/agent` with `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0`: every sampler and the request counter, no HTTP tracing              |
| `pipe`        | as `full`, but stdout is a pipe read by a reader process (the documented `\| pharn-node-diagnostics serve` topology)                                     |
| `observatory` | `--import pharn-node-diagnostics/observatory` with a key: the agent, plus the collector and the pharn.dev exporter in a worker thread; nothing on stdout |
| `tracing`     | agent internals from `dist/` (no auto-start): HTTP tracing on, spans flushed once a second to stdout (a file); no samplers                               |
| `samplers`    | agent internals from `dist/` (no auto-start): samplers and the backpressure probe at 1 s, to stdout (a file); tracing off                                |

`notrace` against `samplers` shows the request counter: beside it they differ only in the auto-start, which
adds no other work per request.

`observatory` sends to an intake on loopback in the harness (`lib/intake.mjs`), so nothing leaves the
machine. The cell fails when that intake gets no request or the target writes to stdout: a mode that is
off would look free. The exporter sends every 10 s, so in a default cell (6.5 s) the only send is the one
at exit, outside the measured window. Use `--duration 15` to measure one. The CPU time is that of the
whole process, the worker thread included.

The target's stdout is a file in the cell's temporary directory for every variant but `pipe`. For
`pipe` the harness forks a reader process (`lib/pipe-reader.mjs`) and hands its stdin to the
target as stdout, so the agent's per-tick write burst goes into a pipe that another process
drains, as it does under `node --import pharn-node-diagnostics/agent app.js | pharn-node-diagnostics serve`. The
reader runs on its own event loop, so the harness's load generator does not slow it down.

**What is measured.** On the load generator: requests per second and the p50/p99 latency, from
the HDR histogram in `node:perf_hooks`. In the target, for the measured window only: CPU time
(`process.cpuUsage`, reported per request and as % of one core), event-loop utilisation
(`performance.eventLoopUtilization`), RSS at the end, and GC count and total pause
(`PerformanceObserver` on `gc` entries). From the target's stdout, for the whole cell (warm-up
included), once the target has exited: `out KiB`, the bytes the agent wrote (for `pipe`, the bytes
the reader consumed), and `bp events`, the backpressure events summed over the agent's sample
lines.

**Reading the tables.** Each workload gets one table on stdout (Markdown, so it pastes into a PR
or a job summary as is). Every value is the median across rounds; `±` after rps is the coefficient
of variation across rounds; percentages in parentheses are the change versus `none`.

- Where the server has spare CPU (ELU well below 1), the cost shows up as **CPU µs/req**, not as
  throughput or latency. Where it is saturated (ELU ≈ 1), it shows up as lower rps and higher p50.
- `idle` should be indistinguishable from `none`. `full` ≈ `tracing` + `samplers`; tracing is
  where the per-request cost is.
- On Node 22, `AsyncLocalStorage` rides on `async_hooks`, so `promise` under `full`/`tracing` is
  much slower than on Node 24. Compare with
  `--node-arg=--experimental-async-context-frame` to see the Node 24 profile on Node 22.
- **RSS is read at the end of a short cell, so it shows how far V8 has grown its young
  generation, not only what the agent keeps.** Under this load V8 grows the young generation to
  its maximum (32 MiB on 64-bit) within a minute or two whether the agent is loaded or not.
  Per-request state that lives across a scavenge (a traced request's context, for one) makes it
  get there sooner, so `tracing` and `full` can read several MiB, up to about 25%, above `none`
  in a 5 s cell and level out in a long run. A real retention cost shows up as old-generation
  growth: run the soak (heap after GC), or compare long runs with `--duration 60` or more, before
  calling an RSS delta a memory cost.

**Noise.** Treat a delta smaller than about twice the CV as noise. On a quiet machine the rps CV
is 1–2 % for `trivial`, `promise` and `cpu`; on shared CI runners expect **CV 3–8 %** on rps and
more on p99. `stream` is the noisiest workload. A loaded laptop (other builds, a browser) makes
every number unreliable; the JSON records the load average at the start so you can tell.

**Exit code.** 0 when every cell ran and no budget is `exceeded` (see below); 1 when the harness
broke (a target crashed, a request failed, the agent reported itself disabled on stderr, its output
could not be counted); 2 when a budget is `exceeded`.

## Budget

The benchmark has three budgets, in `bench/lib/budget.mjs`:

| Workload   | Compared             | Metric     | Budget           |
| ---------- | -------------------- | ---------- | ---------------- |
| `trivial`  | `full`/`none`        | CPU µs/req | at most **+25%** |
| `trivial`  | `observatory`/`none` | CPU µs/req | at most **+25%** |
| `outbound` | `full`/`none`        | CPU µs/req | at most **+25%** |

The `observatory` (CORE-1126) and `outbound` (CORE-1134) budgets are new and have no nightly history yet:
everything measured below is about `full` on `trivial`, and the same rule judges all three. One local measurement (Apple M2, Node 24.13.1, rounds
without other load): `observatory` between -3% and +22%, median +3% over 15-second cells; `full` between
+2% and +20%. `outbound`, on the same laptop with other work running (median of 5 rounds): `full` +11% on
Node 24.13.1 and +20% on Node 22.18.0, the version the nightly job runs; the agent without client spans
measured +5% and +15% in the same runs (`docs/LIMITS.md` §1).

The delta depends on the CPU model GitHub picks for the runner. Over 40 nightly runs (Node 22.18,
15 November to 23 December 2026) its median was about +6% on AMD EPYC 9V45, +15% on Intel Xeon
8573C, +20% on EPYC 7763 and +21% on EPYC 9V74; two runs on Xeon 8370C read +26% and +34%, and two
on Xeon 6975P-C -5% and +2%. On some runners the usual cost is therefore close to the budget, and
noise can push the median over it.

So a run is `exceeded`, and exits 2, only when at least two rounds ran and the lowest `full` round
is over the highest `none` round by more than the budget. A median over the budget without that is
`noisy` and does not fail. A run that did not include both cells reports the budget as `skipped`.
The verdicts are printed under the tables and kept under `budgets` in the JSON.

This replaced a limit on the coefficient of variation, which says how much rounds vary, not whether
the two cells overlap: the run of 2026-12-18 failed at +29.0% with a CV of 7.7%, while its closest
rounds were 8.2% apart. A rerun was the alternative, but it stays on the same CPU, so it can breach
again, and it makes the nightly longer.

What this gives up: one low `full` round or one high `none` round is enough to turn a real
regression into `noisy`. The first cell of a nightly run is always `trivial`/`none` and often reads
high, which adds to it. Each extra round is one more chance of an outlier, so `--rounds 5` gives a
steadier median but makes `exceeded` harder to reach.

Replayed on those 40 runs, the rule fails none as measured (the CV rule 3), 38 with `full` raised by
50% (the CV rule 30), but only 22 with `full` raised by 25% (the CV rule 29). Those runs were also
used to choose the rule. On the 41 earlier runs (7 October to 14 November 2026), which were not, it
fails none (the CV rule 3), 41 (32) and 26 (31). Over all 81 runs the lowest `full` round was at
most 22.5% over the highest `none` round, so a false failure stays possible. Look for smaller
regressions in the trend of the artifacts, comparing runs on the same CPU model.

**JSON.** One file per run: run metadata (commit, Node version, platform, CPU, load average,
settings), `summary[workload][variant][metric]` with `median`, `min`, `max`, `cv` and `n` plus
`deltaVsNone`, the budget verdicts under `budgets`, and every raw cell under `cells` (the agent
output counts under `output`).

## Soak test

```bash
node bench/soak.mjs                    # 120 s
node bench/soak.mjs --duration 30      # quick run; the heap baseline moves to 7.5 s
```

Three processes for the whole run:

1. **App** — `node --expose-gc --import pharn-node-diagnostics/agent` with `PHARN_NODE_DIAGNOSTICS_INTERVAL_MS=100` and
   `PHARN_NODE_DIAGNOSTICS_OUTPUT=stdout`, serving a mix of the benchmark workloads under closed-loop load
   (`--connections`, default 8). Every request path is unique, and one request in eight stalls a
   `Writable`, so the backpressure probe churns too.
2. **Collector** — `node --expose-gc`, reading the app's NDJSON (piped through the harness) into
   `pharn-node-diagnostics/collector`, and keeping every other module busy:
   - `pharn-node-diagnostics/dashboard` serves it to SSE clients: `--sse-concurrency` loops (default 10) that
     connect, read for 20–300 ms and hang up, plus `--stalled-clients` (default 5) that connect at
     the start and never read until the end;
   - `pharn-node-diagnostics/otel` metric and trace exporters flood a dead endpoint (500 batches per 100 ms each);
   - `pharn-node-diagnostics/analyzer` symbolizes twice a second, on a persistent pool and every fourth time on a
     fresh pool (a Worker created and terminated per call);
   - `pharn-node-diagnostics/plugin-runner` runs the built-in rules every second, plus a rule that times out every
     fifth run (the sandbox child is killed and respawned).
3. **Harness** — load generator, SSE clients, and the checks.

Heap-after-GC (`gc()` with `--expose-gc`, minimum of three readings) is taken in both processes
at the baseline (`--baseline`, default `min(30 s, duration / 4)`) and at the end, while the load
is still running. Then everything is closed and the run **fails (exit 1)** if:

- heap-after-GC grew more than `--max-heap-growth` (default 10 %) in either process;
- a Worker thread or child process outlived its owner's `close()` (counted in-process and with
  `pgrep -P`);
- the dashboard still has clients after every client hung up;
- any HTTP request or SSE connection failed;
- either process did not exit on its own once closed (a leaked handle), or exited non-zero;
- the agent reported itself disabled on stderr, or the NDJSON pipe failed;
- either process's heap passed `--heap-ceiling` (default 512 MiB) at a 5 s probe — the run stops
  early rather than exhaust the machine.

The lines after the table are informational: request rate, SSE cycles and dropped events,
NDJSON lines and windows received (fewer windows than expected means agent samples were lost on
the way), exporter drops and failures, analyzer and plugin-runner outcomes, and the first error
of each kind. `--out` also writes everything as JSON.

## In CI

`.github/workflows/nightly.yml` runs both daily (and on demand via `workflow_dispatch`) on the
Node floor from `.nvmrc`, as two non-required jobs:

- **Nightly benchmark** — a soft check. Tables in the job summary, JSON uploaded as the
  `overhead-benchmark` artifact (kept 90 days) for comparing runs over time. It fails when a
  budget above is `exceeded` (exit 2) or the harness broke (exit 1). The workflow is not a required
  check, so a failure alerts without blocking a merge.
- **Nightly soak** — fails the workflow on a leak (exit 1 above).

The benchmark does not run on pull requests: shared-runner noise (CV 3–8 %) is larger than most
real regressions, so it would block PRs on noise. If a PR touches a hot path (the HTTP wrapper,
the write wrapper, the samplers, the exporter), run it locally before and after the change and
put both tables in the PR.

A hard release gate is a later decision. When there is one, it is meant to be run as:

```bash
node bench/overhead.mjs --rounds 5 --workloads trivial,promise --variants none,full --out release.json
```

and to compare the `full` versus `none` p50 and CPU µs/req deltas against the trailing median of
the nightly artifacts, not against a fixed number.
