# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Pharn Node Diagnostics

> All-seeing runtime diagnostics for Node.js.

## Repo state & commands

**Package manager: npm.** Pharn Node Diagnostics is one normal npm package (a single root `package.json`).
Use npm only; don't add another package manager or its lockfile. Commit `package-lock.json`.

Commands (run from the repo root):

```bash
npm install
npm run build           # dual build into dist/: ESM (dist/esm) + CJS (dist/cjs)
npm run check:exports   # after build: every `exports` subpath loads via import and require
npm run typecheck       # tsc --noEmit over src/, test/ and the repo's own scripts and configs
npm test
npm run lint
npm run format:check
```

Run one module's tests with `npx vitest run src/<module>`, or one file with `npx vitest run <path>`.

**Every file you write must pass `npm run format:check`.** Run `npx prettier --write <file>` on each
source or test file you create or edit, before running any gate. CI fails on unformatted files.

## Companion docs

- `ARCHITECTURE.md`: data flow, in-process diagram, **who may import what**.
- `FEATURES.md`: full feature scope (everything is in scope; ✅ implemented, 🟡 partly, ⬜ not built yet).
- `ROADMAP.md`: build order S0–S8 (dependency order, not scope cuts). Each
  step must leave `main` compiling and runnable.
- `CONTRIBUTING.md`: the rules PRs are checked against.

Pharn Node Diagnostics is a runtime diagnostics agent for Node.js processes. You drop in a single
`require('pharn-node-diagnostics/agent')` (or `import 'pharn-node-diagnostics/agent'`) and the process writes
NDJSON with event loop lag, memory pressure, stream backpressure hotspots, GC events, and
request traces; pipe it into `pharn-node-diagnostics serve` (`src/cli`) for the dashboard — **with zero external
dependencies in the agent**, no Datadog, no hosted account. Works locally and in production.

This is an open-source product, treated as one from day one — not a learning toy.

---

## Why this exists (don't lose this framing)

The market gap is real and it drives the design:

- `clinic.js` is heavy and one-shot (capture → analyze offline).
- OpenTelemetry is powerful but complex to set up for a quick look.
- Datadog and friends cost money and require an account.

Pharn Node Diagnostics is the thing you reach for at 2am when something is broken: one line,
runs in-process, works locally and in prod. **The "zero external dependencies in
the agent" constraint is the killer adoption feature — never compromise it.**

---

## Architecture

One npm package (`pharn-node-diagnostics`) with twelve modules under `src/`, each exposed as a subpath
export (`pharn-node-diagnostics/agent`, `pharn-node-diagnostics/collector`, …), plus the CLI (`src/cli`, the
`pharn-node-diagnostics` executable via `package.json` `bin`, ESM-only and not an `exports` subpath):

```
pharn-node-diagnostics/
├── src/
│   ├── agent/          # pharn-node-diagnostics/agent — core, injected into the monitored process
│   ├── collector/      # pharn-node-diagnostics/collector — metric aggregation, stream pipeline
│   ├── analyzer/       # pharn-node-diagnostics/analyzer — Worker Threads, heap analysis
│   ├── dashboard/      # pharn-node-diagnostics/dashboard — lightweight UI (SSE + vanilla JS)
│   ├── plugin-runner/  # pharn-node-diagnostics/plugin-runner — isolated-vm sandbox for user rules
│   ├── otel/           # pharn-node-diagnostics/otel — opt-in OTLP/HTTP JSON export (Node core only)
│   ├── pharn/          # pharn-node-diagnostics/pharn — opt-in link sending error groups to pharn.dev
│   ├── express/        # pharn-node-diagnostics/express — opt-in Express middlewares: route template, handled errors
│   ├── fastify/        # pharn-node-diagnostics/fastify — opt-in Fastify plugin: route template, handled errors
│   ├── observatory/    # pharn-node-diagnostics/observatory — opt-in: agent, collector and pharn link in one process
│   ├── hono/           # pharn-node-diagnostics/hono — opt-in Hono error handler (Node.js): handled errors, route template
│   ├── nestjs/         # pharn-node-diagnostics/nestjs — opt-in NestJS exception filter: handled errors, route template
│   ├── cli/            # `pharn-node-diagnostics serve`: collector + dashboard (+ rules, OTLP, pharn link) on the agent's stdout
│   ├── shared/         # Node-core helpers for more than one module (not an exports subpath)
│   └── release/        # release-pipeline tests (public API surface, publish workflow)
├── test/               # Vitest global setup (builds dist/ once when stale), test/support.ts helpers
├── scripts/            # dual ESM + CJS build, exports/package/install checks, release tooling
├── bench/              # overhead benchmark and soak test (run nightly)
├── docs/               # LIMITS, THREAT-MODEL, RELEASING, decisions/, schema/ and other docs
├── examples/
│   ├── express-app/    # a node:http app with the agent, wired to collector, dashboard, alert
│   ├── fastify-app/    # a Fastify app with pharnNodeDiagnosticsPlugin: route templates and handled errors
│   ├── nextjs-app/     # a Next.js-style onRequestError hook reporting handled errors; serverless/
│   │                   #   is a real Next.js 16 app (own package.json, not in the root install)
│   └── worker-pool/    # Worker Threads, a heap snapshot analysed on the analyzer pool
```

### Module responsibilities

- **agent** — runs inside the monitored process. Collects raw signals (event loop
  lag, memory, GC, stream backpressure, traces). Must stay dependency-free and keep its
  overhead measured and within the benchmark budget (see "Technical constraints"). This is the
  module users load.
- **collector** — aggregates raw metrics. Owns the stream pipeline: raw metrics →
  aggregated time windows → alerts (Transform streams).
- **analyzer** — CPU-heavy work (heap snapshot analysis, stack-trace
  symbolization) runs here in Worker Threads so the monitored process's event loop
  is never blocked. Worker pools for heap snapshot analysis and stack-frame symbolization.
- **dashboard** — lightweight UI. Vanilla JS, no framework, no bundler. Receives
  data over SSE (Server-Sent Events).
- **plugin-runner** — optional. Users can write custom diagnostic rules (e.g.
  "flag event loop p99 above 50 ms for 3 windows in a row"). Rules execute inside `isolated-vm` with a
  hard memory limit and timeout. `pharn-node-diagnostics serve --rules <file>` (the collector's `rules` option) runs
  them on each closed window and raises their findings as alerts.
- **otel** — optional. OTLP/HTTP JSON export of collector windows (metrics) and
  spans (traces), Node core only, outside the agent.
- **pharn** — optional. The link to pharn.dev (`docs/decisions/0001-PHARN-DEV-LINK.md`): off until
  a key is set; a collector listener that sends allow-listed error groups
  (`docs/schema/production-errors.v1.json`), a second one, `createPharnContentExporter`, that exists
  only when created and sends redacted error messages to an address the caller names, which must not
  be the error groups' default one (CORE-1136), plus the payload builder and sender for in-process use,
  and `reportNextError`, the in-process reporter for Next.js `onRequestError` on a serverless function
  (an error at once and its repeats within a second as one count, handed to `waitUntil`; importing it
  starts no sampler or tracing; with an agent in the process it also records the error and its route
  template there, and under the observatory it leaves the send to that while its agent takes errors), and `reportError` and `wrapHandler`, the same for any other function
  (AWS Lambda first), awaited before the handler returns. Node core only, outside the agent.
- **express** — optional. Two Express middlewares that run in the monitored process: `requestMiddleware`
  records the matched route's pattern on the request's span and errors (`route`), `errorMiddleware`
  passes errors to `captureError`. The contract for further framework integrations is in
  `ARCHITECTURE.md` ("Framework integrations").
- **fastify** — optional. One Fastify plugin that runs in the monitored process, `pharnNodeDiagnosticsPlugin`: it
  records the matched route's template on the request's span and errors (`route`) and reports each
  error Fastify passes to `onError` hooks as `captureError` does. Same contract as `express`.
- **hono** — optional. `errorHandler(routePath, handler?)` for Hono's `app.onError`, in the monitored
  process, on Node.js with `@hono/node-server`: it reports the error as `captureError` does, records the
  matched route's template on the failed request's span and error (`route`), then answers as the app
  would without it. Same contract as `express`.
- **nestjs** — optional. `exceptionFilter(filter)` wraps a NestJS exception filter, in the monitored
  process, on Nest's Express or Fastify adapter: it reports the exception as `captureError` does, records
  the matched route's template on the failed request's span and error (`route`), then the wrapped filter
  answers. Same contract as `express`.

- **observatory** — optional. The pharn.dev link inside a server's process, off until
  `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` is set: starts the agent with an output in memory instead of stdout, and runs the
  collector and the pharn exporter in one worker thread for the life of the process.

### Dependency boundaries

- `src/agent` imports **Node core only** (`node:` builtins) and its own files: no
  third-party deps _and no imports from the other modules_ (an ESLint rule enforces
  this). Everything else depends on the agent, never the other way round. The root
  `package.json` keeps no runtime `dependencies`; heavier deps (e.g. `isolated-vm`)
  are optional peer dependencies used only by the module that needs them.
- `src/collector` consumes agent output. `src/dashboard` reads collector
  output. `src/plugin-runner` reads aggregated data only.
- `src/analyzer` is pure CPU work in Worker Threads with no app coupling. The one in-process
  exception is `mapErrorFramesInProcess` (CORE-550), which maps Next.js frames in a serverless
  function's own process, as `ARCHITECTURE.md` says; `src/observatory` calls it in its worker thread.
- OTel export lives in an opt-in adapter outside the agent core; so does the pharn.dev link
  (`src/pharn`). The built agent holds no code that opens a connection (a test reads it).
- `src/express` and `src/fastify` import agent files only, never their framework or its types (an ESLint
  rule enforces this). Express and Fastify are dev dependencies, for the tests and
  `examples/fastify-app`.
- `src/observatory` imports Node core, agent files (never `agent/auto.js`), the collector, analyzer,
  pharn and `src/shared` only (an ESLint rule enforces this); nothing imports it.
- `src/hono` follows the same rule: never Hono or its types. The app passes in `routePath`. Hono and
  `@hono/node-server` are dev dependencies, for its tests.
- `src/nestjs` follows the same rule: never `@nestjs/*` or its types. The app passes in the filter that
  answers. The `@nestjs/*` packages are dev dependencies, for its tests.
- `src/cli` imports Node core, the collector, dashboard, analyzer, otel, pharn and plugin-runner
  entrypoints, and `src/shared` only (the analyzer for error frame symbolization, which the
  collector takes as a function; otel for the opt-in OTLP export, created only with an endpoint or the
  observatory opt-in; pharn for the opt-in link, created only when `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` is
  set; the plugin runner for `--rules`, which the collector takes as rule runs and never imports
  itself); nothing imports it.

---

## How the core Node.js concepts map to features

These aren't bolted on — each is load-bearing in the design:

- **AsyncLocalStorage** → core tracing mechanism. Each incoming HTTP request's handler
  runs inside an `AsyncLocalStorage` context holding its `traceId`, so the id follows the
  request's async work with **no instrumentation of user code**, and to the spans of the HTTP requests
  the app sends meanwhile (observed through `diagnostics_channel`, never patched). The agent uses no
  `async_hooks` hooks (`createHook`); `AsyncLocalStorage` does the propagation.
- **Streams + backpressure** → the agent writes NDJSON through bounded drop-oldest
  queues and never waits on a slow reader. Collector Transform streams turn raw
  metrics into aggregated windows and then alerts; the dashboard pushes those to the
  browser over SSE.
- **Worker Threads / CPU parallelism** → heap-snapshot analysis and stack-trace
  symbolization happen in a Worker Thread, never on the monitored event loop. Worker
  pools run them in parallel.
- **Security / sandboxing** → the plugin runner executes user-supplied rules in
  `isolated-vm`, in a child process, with a hard memory limit and timeout. When the host runs
  under the Node Permission Model (`--permission`, stable since Node 22.13; older 22.x used
  `--experimental-permission`), the plugin runner's child inherits those flags.
- **V8 performance / memory** → exposes `v8.getHeapSpaceStatistics()`, surfaces GC
  events through a `PerformanceObserver` on `'gc'` entries, supports on-demand heap
  snapshots, and ships a parser for `--trace-deopt` output. `pharn-node-diagnostics serve` feeds it the deopt
  lines of an app started with `node --trace-deopt` and shows the deoptimized functions; the agent
  itself captures nothing.

---

## Technical constraints (hard rules)

- **Zero external dependencies in `src/agent`.** This is the product's whole
  point. Anything the agent needs comes from Node core. No exceptions.
- **Dual package: ESM + CJS.** Every module has a correct `exports` subpath with
  `import` and `require` conditions, each with its own types.
- **TypeScript strict mode throughout.** No `any` without an explicit comment
  explaining why.
- Dashboard UI: vanilla JS, no framework, no bundler. Keep it tiny.
- Agent overhead on the monitored process is measured, not assumed. The measured costs
  (tracing is where the per-request cost is) are in `docs/LIMITS.md` §1; the benchmark is
  `bench/overhead.mjs`, its budget is in `bench/README.md` ("Budget", `bench/lib/budget.mjs`),
  and the nightly workflow (`.github/workflows/nightly.yml`) runs it as a soft check. A change
  that adds per-request or per-write work in the agent must not exceed that budget.

---

## Coding conventions

- `node:async_hooks` is imported in exactly one file, `src/agent/context.ts`, and only for
  `AsyncLocalStorage`. **Nowhere else imports from `async_hooks` directly.**
- Every Worker Thread or sandbox child file under `src/` lives in a `src/<module>/workers/`
  subdirectory (`src/analyzer/workers/`, `src/plugin-runner/workers/`, `src/observatory/workers/`). Never inline,
  `eval`-based workers.
- A test-only worker lives in `src/<module>/fixtures/`, which the build excludes.
- Stream pipelines always use `stream/promises` `pipeline()` — **never `.pipe()`**.
- Error handling: every stream, every worker, every plugin execution is wrapped
  with explicit error handling. **No silent failures, no swallowed rejections.**
- Metrics aggregation uses integer math wherever possible — avoid float drift in
  counters.

---

## Open-source-from-day-one

- Conventional commits; releases publish on merge: a PR that bumps `package.json`,
  `package-lock.json` and adds a `## [X.Y.Z]` section to `CHANGELOG.md` is the release — CI
  publishes to npm with provenance, then tags and creates the GitHub Release. `CHANGELOG.md` is
  kept by hand. See `docs/RELEASING.md`.
- `CONTRIBUTING.md`, labeled `good-first-issue`s.
- CI/CD via GitHub Actions (format, lint, typecheck, test, build, action pins, CodeQL, gitleaks;
  release on merge of a version bump).
- OpenTelemetry instrumentation is a natural integration target — Pharn Node Diagnostics emitting
  OTel traces/metrics turns it into a credible observability story (and is itself
  a portfolio signal). Treat OTel export as a first-class optional output, not the
  core (the core stays dependency-free).
- Launch plan: technical blog content + a "Show HN" post.

---

## Architecture decisions (full build — locked, override if you disagree)

We're building the full version, so these forks are decided up front rather than
discovered mid-implementation. These are recommended defaults; flip any of them
deliberately, but don't leave them implicit.

- **Minimum Node.js version: Node 22.18.0 as the floor** (`engines.node` `>=22.18.0`,
  `.nvmrc` `22.18.0`; 24 fine too). 22.18 is the lowest version the full test suite
  passes on (it loads `.ts` workers through type stripping). This is
  the lever for the Permission Model and `node:` imports.
- **Persistence: in-memory ring buffer always, plus opt-in disk persistence** of
  recent windows (append-only file, no external DB — keeps the
  dependency-free, local-first identity).
- **Dashboard exposure in production: token-gated by default.** The SSE endpoint
  and UI require a token when not bound to localhost or when `allowedHosts` names a
  non-loopback host; never exposed unauthenticated
  in prod.
- **Pin the toolchain:** `.nvmrc` matching the Node floor, plus `engines` (`node` and `npm`) in the
  root `package.json`. CI uses `npm ci` against the committed `package-lock.json`.
