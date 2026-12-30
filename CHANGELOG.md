# Changelog

All notable changes to Pharn Node Diagnostics are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). Releases publish when a version-bump PR merges to
`main`; see [`docs/RELEASING.md`](./docs/RELEASING.md).

## [Unreleased]

### Fixed

- A process whose app had ended could stay up for good when the agent's output file was slower than the
  sampling interval: each write found the next sample waiting. The agent now takes no sample while its
  own write is the only thing keeping the process up.

### Changed

- The five agent skills (`pharn-node-diagnostics-setup`, `-diagnose`, `-verify`, `-memory`, `-rules`) live
  in this repository and install from it (CORE-1923):
  `npx skills add pharn-dev/pharn-node-diagnostics --skill 'pharn-node-diagnostics-*'`, or
  `claude plugin install pharn-node-diagnostics --marketplace pharn-dev/pharn-node-diagnostics`. They are in
  `plugins/pharn-node-diagnostics`, with their sources and tests in `agent-skills/`, and CI tests them
  against the package in the same commit. The copy in `.agents/skills` is gone. The npm package does not
  change: it ships `dist/` only.
- The agent skills are 0.4.0 (CORE-1941). `setup` installs from the first source that has the version: npm,
  the release tag, or `main` built from source, which is the only one that works before the npm release. The
  skills now cover `serve --rules` and how its file differs from the alert JSON, `serve --otlp-endpoint`,
  deoptimized functions with `node --trace-deopt`, and when to set
  `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS`, `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS` and
  `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL`. The npm package does not change.
- The skills' data reference said the collector skips errors and headers of a second process on one
  stream and keeps its spans. In 0.10.x it skips that process's samples and spans and uses its errors and
  headers. The text now says so.
- The skills' `collect` helper lets a span choose the process it follows, as the collector does. When a
  span of another process came first, it reported sample spacing and loss counters for a process the
  collector had skipped.
- The README is short: what the tool does, a new recording of the dashboard, two commands and three facts. Its
  detail moved to pages of its own in `docs/`, and `docs/README.md` links them all. Nothing the package does changes.

### Removed

- The `pharn-guard-*` skills that were vendored in `.agents/skills`. The Pharn Guard check in CI is
  unchanged.

## [0.10.0] - 2026-12-29

Pharn Node Diagnostics is a local tool only (CORE-1928). The opt-in link to pharn.dev and the client for
pharn-observatory are deleted, not turned off: neither had a server a user could reach. The package holds
no remote address any more. It connects only to one you name, an OTLP endpoint or an alert webhook, and
the OTLP export works as before.

If you set none of the variables listed under Removed and use none of the names there, nothing changes for
you. Version 0.9.0 was not published to npm: 0.10.0 is the first release under the name
`pharn-node-diagnostics`, and upgrading from 0.4.0 also brings the changes of every version in between.

### Added

- `pharn-node-diagnostics/nextjs`: `reportNextError(error, request?, context?)` for Next.js's
  `onRequestError`. It records the error and the route template (`/blog/[slug]`) as the function of the same
  name in `pharn-node-diagnostics/pharn` did next to an agent, and sends nothing. It has no options.
- `pharn-node-diagnostics serve` prints one warning at start when a variable listed under Removed is still
  set. It names the variable, never its value.

### Changed

- **Breaking, check this if you had a pharn.dev key set:** with `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` or
  `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY` in the environment, `serve --otlp-endpoint` and every exporter of
  `pharn-node-diagnostics/otel` used to leave out request paths, the host name and the pid. They now send
  them, as they always did without a key. In code, pass `profile: 'metadata'` to leave them out; `serve` has
  no option for it. The start line on stderr names the destination and says what is sent.
- **Breaking:** with `PHARN_NODE_DIAGNOSTICS_OBSERVATORY=1`, `OTEL_EXPORTER_OTLP_ENDPOINT` and
  `OTEL_EXPORTER_OTLP_HEADERS` used to be ignored. They are now used.
- An OTLP exporter for an endpoint on pharn.dev no longer gets the metadata profile and gzip by itself. The
  options `profile` and `compression`, and `OTEL_EXPORTER_OTLP_COMPRESSION`, work as before.
- The agent warns about a variable listed under Removed as it does about any unknown
  `PHARN_NODE_DIAGNOSTICS_*` name, one line each on stderr, and runs on.
- The agent skills in `.agents/skills` target 0.10.x.

### Removed

- **Breaking:** the export `pharn-node-diagnostics/pharn`, with `createPharnExporter`,
  `createPharnContentExporter`, `createPharnSender`, `buildPharnPayload`, `DEFAULT_PHARN_URL`, `reportError`,
  `wrapHandler`, `countRequest` and their types. `reportNextError` moved, see Added. Reporting from a
  serverless function is gone with it: nothing reads the agent's output there.
- **Breaking:** the export `pharn-node-diagnostics/observatory`, with `close`. Load
  `pharn-node-diagnostics/agent` and pipe the app into `pharn-node-diagnostics serve` instead.
- **Breaking:** from `pharn-node-diagnostics/analyzer`: `mapErrorFramesInProcess`,
  `DEFAULT_MAX_IN_PROCESS_MAP_BYTES` and the type `InProcessFrameMapOptions`. `serve --repo-root` and
  `createErrorFrameSymbolizer` still map frames, and `addNextServerSourceMapsToTraces` stays.
- **Breaking:** the option `--otlp-observatory` of `serve`. It is now an unknown option (exit code 2).
- **Breaking:** the variables `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`, `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY`,
  `PHARN_NODE_DIAGNOSTICS_PHARN_URL`, `PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION`,
  `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES`, `PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL`,
  `PHARN_NODE_DIAGNOSTICS_OBSERVATORY` and `PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL`.
- **Breaking:** the `pharn` option of `createDashboardServer`, the `pharn` event of the dashboard's `/events`
  stream and the line it showed on the page.
- **Breaking:** the counters `pharn.dropped`, `pharn.messagesSent` and `pharn.messagesDropped` on the
  `counts:` line of `serve`.
- **Breaking:** the payload schemas `docs/schema/production-errors.v1.json` and `production-errors.v2.json`,
  which shipped in the package.

## [0.9.0] - 2026-12-29

The project is renamed from Phargus to **Pharn Node Diagnostics**. Nothing else changes: every feature,
default and limit is as in 0.8.0. The old names have no aliases, so every item below needs a change on
your side. An old `PHARGUS_*` variable or `phargus.config.json` left in place is ignored without a
warning, `PHARGUS_ENABLED=false` included. Entries for earlier versions keep the names they shipped with.

Versions 0.5.0 to 0.8.0 were not released. Upgrading from 0.4.0 also brings the changes listed under
those versions in `CHANGELOG.md`, which include one breaking TypeScript change (`Alert`) and one
security fix.

### Changed

- **Breaking:** the npm package is `pharn-node-diagnostics`, without a scope; it was
  `@pharn-dev/phargus`. All twelve subpaths move with it, for example `@pharn-dev/phargus/agent` to
  `pharn-node-diagnostics/agent`.
- **Breaking:** the command is `pharn-node-diagnostics`, as in `npx pharn-node-diagnostics serve`; it
  was `phargus`.
- **Breaking:** the config file is `pharn-node-diagnostics.config.json`; it was `phargus.config.json`.
- **Breaking:** every environment variable starts with `PHARN_NODE_DIAGNOSTICS_`; the prefix was
  `PHARGUS_`. The rest of each name is unchanged:
  - agent: `ENABLED`, `CONFIG`, `COMMIT`, `INTERVAL_MS`, `OUTPUT`, `OUTPUT_MAX_BYTES`, `QUEUE_BOUND`,
    `SPAN_BUFFER`, `SPANS_WITH_OTEL`, `ERROR_MESSAGES`, `TRACEPARENT_HOSTS`, `OUTBOUND_TARGETS`;
  - `serve`: `TOKEN`, `DEBUG`, `PERSIST`, `REPO_ROOT`, `REPO_SUBDIR`, `OBSERVATORY`, `OBSERVATORY_URL`;
  - pharn.dev link: `PHARN_KEY`, `PHARN_PREVIEW_KEY`, `PHARN_URL`, `PHARN_SCHEMA_VERSION`,
    `PHARN_MESSAGES`, `PHARN_CONTENT_URL`. For example, `PHARGUS_PHARN_KEY` is now
    `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`.
- **Breaking:** exported names: `phargusPlugin` (Fastify) is `pharnNodeDiagnosticsPlugin`, and
  `PhargusPermissionError` is `PharnNodeDiagnosticsPermissionError`. The `name` of a config error is
  `PharnNodeDiagnosticsConfigError`.
- **Breaking:** error codes start with `PHARN_NODE_DIAGNOSTICS_` instead of `PHARGUS_`:
  `ERR_PERMISSION_DENIED`, and the plugin runner's `RULE_THREW`, `RULE_TIMEOUT`, `RULE_MEMORY_LIMIT`,
  `RULE_COMPILE_ERROR`, `RULE_INVALID_RESULT`, `RULE_INVALID_PARAMETER`, `RULE_FILE_UNREADABLE`,
  `RULE_DUPLICATE_ID`, `RULES_DIR_UNREADABLE`, `ISOLATED_VM_MISSING`, `SANDBOX_CRASHED` and
  `RUNNER_CLOSED`.
- **Breaking:** the bundled rules are `pharn-node-diagnostics/event-loop-lag`,
  `pharn-node-diagnostics/heap-growth` and `pharn-node-diagnostics/gc-pause-share`; the prefix was
  `phargus/`. A `--rules` JSON file that names them needs the new ids.
- **Breaking:** OTLP metric names start with `pharn_node_diagnostics.` instead of `phargus.`, for example
  `pharn_node_diagnostics.event_loop.lag.max`, and the log attribute `phargus.error.signature` is
  `pharn_node_diagnostics.error.signature`. The instrumentation scope and the default `service.name` are
  `pharn-node-diagnostics`; they were `phargus`. Dashboards and alerts built on the old names need an
  update.
- **Breaking:** requests to pharn.dev and OTLP endpoints name the client `pharn-node-diagnostics` in the
  `user-agent` header and in `sdk.name` (payload version 2); it was `phargus`. The payload schemas change
  in their descriptions only.
- **Breaking:** stderr lines start with `[pharn-node-diagnostics]` (agent, observatory) or
  `pharn-node-diagnostics:` (`serve`), process warnings are named `PharnNodeDiagnostics*Warning`, and heap
  snapshot files are named `pharn-node-diagnostics-*.heapsnapshot`. They used `phargus` and `Phargus`.
- The dashboard's session cookie has a new name, so a signed-in browser signs in once more.
- The repository is `pharn-dev/pharn-node-diagnostics`. The agent skills in `.agents/skills` are named
  `pharn-node-diagnostics-*` and are kept in this repository. They target 0.9.x: their summaries leave
  requests the app sends out of the request figures, and they accept the alerts of `serve --rules`.

## [0.8.0] - 2026-12-24

Versions 0.5.0, 0.6.0 and 0.7.0 were not published to npm. Upgrading from 0.4.0 also brings the changes
listed under 0.7.0, 0.6.0 and 0.5.0 in `CHANGELOG.md`, which include one breaking TypeScript change
(`Alert`) and one security fix.

What this release does not do yet: the address `phargus serve --otlp-observatory` sends to,
`https://pharn.dev/api/v1/otlp`, is provisional until pharn.dev's OTLP intake exists. The errors sent to
pharn.dev carry no route template, because their payload has no field for one. The Hono, NestJS and
Next.js helpers record a route for failed requests only. The AWS Lambda helpers were tested against a
local intake, not on AWS. A request sent with `node:http2` gets no span.

### Added

- `@pharn-dev/phargus/observatory`, an opt-in entry that sends production errors to pharn.dev from inside
  the app's process (CORE-1126), with no pipe and no second process:
  `PHARGUS_PHARN_KEY=<key> node --import @pharn-dev/phargus/observatory dist/server.js`. It runs the agent, and the collector and the
  exporter in one worker thread; frames are mapped with the source maps next to the built files,
  relative to the working directory or `PHARGUS_REPO_ROOT`. It sends the same error groups and request
  counts as `phargus serve` and writes nothing to stdout. The process's exit, also after a crash, waits
  up to 2 seconds for the last ones, and `close()` sends them from a shutdown handler. When the
  worker thread falls more than 256 lines behind, the oldest are dropped, with one warning, and their
  number is printed at the end. Without a key it starts nothing. `bench/overhead.mjs` measures it as the `observatory` variant.
- Spans of the HTTP requests the app sends while it serves one (CORE-1134), made with `node:http`,
  `node:https`, `fetch` or `undici`: the span line has `kind: 'client'`, the method, the status, the time
  to the response headers, and the request's span as `parentSpanId`. The dashboard's waterfall shows them
  under the request with an arrow, and OTLP sends them with the kind CLIENT (`SPAN_KIND_CLIENT`, a new
  export of `@pharn-dev/phargus/otel`); both mark one as an error from status 400. They are not counted as
  requests. What they change when you upgrade is under Changed.
- `PHARGUS_TRACEPARENT_HOSTS` (config key `traceparentHosts`, empty by default): the host names whose
  requests get a W3C `traceparent` header, so that one trace covers both services (CORE-1134). `*` is
  every host, and an IPv6 address goes in brackets (`[fd00::7]`). By default no request is changed. A header the app sets itself is kept, and none is added
  next to an OpenTelemetry SDK, which sends its own.
- `PHARGUS_OUTBOUND_TARGETS=1` (config key `outboundTargets`, off by default) records the host and the
  path, without the query, of those requests (CORE-1134): `host` and `path` on the span line,
  `server.address` and `url.path` in OTLP on the `default` profile, neither on `metadata`.
- `PHARGUS_SPANS_WITH_OTEL=1` (config key `spansWithOtel`, off by default) keeps Phargus's request
  spans next to an OpenTelemetry SDK (CORE-1133); see the change below.
- `PharnSendResult.retryAfterMs`: a 429's `retry-after` in ms, when the intake sent a usable one
  (CORE-1142).
- An error that ends a worker thread is recorded also when the app listens for the worker's `error`
  event (CORE-1127): one `error` line from the main thread, origin `uncaught`, with the worker's frames.
  The app's listeners, exit code and stderr are what they are without the agent.
- Error lines carry `causes`, the class names of up to 3 errors behind the error, from `cause` or the
  first of an `AggregateError`'s `errors` (CORE-1127). They are in the dashboard's data and persisted
  windows, never in the pharn.dev payload.
- `@pharn-dev/phargus/fastify`: one Fastify plugin, `phargusPlugin` (CORE-1149). Registered on the root
  instance, it reports each error Fastify passes to `onError` hooks as `captureError` does, and records
  the matched route's template, plugin prefixes included (`/users/:id`), as `route` on the request's
  span and errors. An error whose `statusCode` or `status` is 400 to 499, such as a failed schema
  validation, is left out. Fastify is not a dependency. CI tests Fastify 5 (5.12.10); the plugin's tests
  were run once by hand on Fastify 4.29.1, 4.10.0 and 4.9.2, and `docs/API.md` says what differs there.
  `examples/fastify-app` is now a Fastify app that uses it.
- `@pharn-dev/phargus/hono`: `errorHandler(routePath, handler?)` for Hono's `app.onError`, on Node.js with
  `@hono/node-server` (CORE-1578). It reports each error as `captureError` does, unless its `status` or
  `statusCode` is 400 to 499 (a 4xx `HTTPException`), records the matched
  route's template (`/users/:id`) as `route` on the failed request's span and error, then answers with
  your handler or as Hono does by default. You pass it `routePath` from `hono/route`. Hono is not a
  dependency. Without the Node.js request (`app.request()` in a test) every error is reported, 4xx
  included. CI tests Hono 5; Hono 4.13.28 and 4.9.9 were checked by hand.
- `@pharn-dev/phargus/nestjs`: `exceptionFilter(filter)` wraps a NestJS exception filter, Nest's
  `BaseExceptionFilter` or your own (CORE-1150). It reports each exception as `captureError` does, unless
  its status is 400 to 499, records the matched route's template, global prefix and version included
  (`/api/v1/users/:id`), as `route` on the failed request's span and error, then lets the wrapped filter
  answer. It works on the Express and the Fastify adapter. NestJS is not a dependency. CI tests NestJS 12
  (12.7.6); 11.2.15 and 10.4.22 were checked by hand. `docs/API.md` says where to register it.
- `wrapHandler(handler)` and `reportError(error)` in `@pharn-dev/phargus/pharn`, for a serverless
  function without Next.js, AWS Lambda first. The wrapper counts each invocation, so the commit has an
  error rate, reports an error the handler throws, and waits for the request to end before it returns;
  the handler's result or error stays the same. `reportError` is for a handler that catches its errors
  itself. Nothing is sent without a key, and nothing of the event or the context ever (CORE-1152). It was
  tested against a local intake, not on AWS.
- Errors that Next.js passes to `onRequestError` carry `route`, the route template (`/blog/[slug]`, never
  the path requested), on the error line and on the failed request's span (CORE-1151). It comes from
  `context.routePath`, when `reportNextError(error, request, context)` is called in a process that runs the
  agent. When the hook runs after the response, the span is written by then and only the error line has
  it. An error without a `routePath` gets no route of its own: one that another integration recorded for
  the request stays. The errors sent to pharn.dev do not carry the route.
  Checked by hand on Next.js 16.4.6; CI runs no Next.js.
- `phargus serve` can send redacted error messages to an address you name, as OTLP log records linked
  to the error group's signature and commit. It is off until `PHARGUS_PHARN_MESSAGES=1`,
  `PHARGUS_PHARN_KEY` and `PHARGUS_PHARN_CONTENT_URL` are all set, and the app must run with
  `PHARGUS_ERROR_MESSAGES=1`. Words and short numbers stay; known secrets, labelled values and long
  numbers are masked; everything else becomes an id, an HMAC with your key, which the endpoint also
  gets. Redaction is best effort: `docs/LIMITS.md` §6 lists what it lets through. The first message of
  each error group in each 10 s window leaves, and the `production-errors` payload is unchanged. In
  code: `createPharnContentExporter` in `@pharn-dev/phargus/pharn`, which does not read the switch
  (CORE-1136).

### Changed

- The agent writes one more span line for each HTTP request the app sends while it serves one
  (CORE-1134), with nothing to turn on. These spans share the span buffer (`PHARGUS_SPAN_BUFFER`, 1024 per
  sampling interval) with those of the requests received, so an app that makes many calls per request
  fills it sooner: raise it when `dropped.spans` grows. A `phargus serve` older than the agent reads them
  as requests the app received: update both. In a collector of your own, `collector.spans` and the `span`
  listener get them too; `kind: 'client'` tells them apart.
- `reportNextError` also hands the error to the agent when one runs in the process, as `captureError`
  does (CORE-1151). While the agent of `@pharn-dev/phargus/observatory` takes errors, the observatory sends the
  error and `reportNextError` does not, so it is sent once, within the agent's limit of 10 handled errors a
  second. When that agent is off (after `close()`, a failed
  worker thread, or a config file that says so) or has not read its config yet, `reportNextError` sends it.
  The recipe for a Next.js server in `docs/API.md` now calls it instead of `captureError`,
  which still works. It sends to pharn.dev too when `PHARGUS_PHARN_KEY` is set for the app: when
  `phargus serve` reads that app's output with a key, leave the key out of the app's environment.
- Next to an OpenTelemetry SDK, detected by its registered tracer provider, error lines and
  `currentTraceId()` carry the active OpenTelemetry span's trace id, and the agent writes no request
  spans, so requests are not traced twice (CORE-1133). The first time it skips any, it prints one
  `[phargus] warning:` line on stderr. The dashboard's request waterfall and the request time per route
  are empty then, and no traces are exported by `phargus serve --otlp-endpoint`, `--otlp-observatory` or
  `createOtlpTraceExporter`; in 0.7.0 a backend that also gets the SDK's traces had each request twice.
  A provider that does not trace HTTP, such as one registered by an error tracker, has the same effect:
  set `PHARGUS_SPANS_WITH_OTEL=1` to keep Phargus's spans. Nothing changes without a registered provider.
- `reportNextError` no longer sends one request per error (CORE-1142). Repeats of an error within 1 s
  leave as one group with their count. An error past 10 sends in flight is no longer dropped: up to 50
  different errors are held and leave with the next request. After a network error, a timeout, a 5xx,
  a 408 or a 429 the errors of that request are held and sent again; they used to be lost. Sending
  pauses first, for 5 s or for a 429's `retry-after` (1 s to 60 s). The first error, or request counted
  with `countRequest`, after the pause sends what was held. A repeat can keep the function running up to
  1 s longer, through `waitUntil`.
- The collector keeps the errors and request counts of every process on a stream, each on the commit
  that process named (CORE-1127). It kept those of the first process only, so a `node:cluster` app's
  worker errors never reached the dashboard or pharn.dev. Windows and spans still follow one process.
  For an app with several processes, `traffic`, the `error` and `requests` listeners and a window's
  `errors` now report more, and `collector.ignored` no longer counts other processes' errors and header
  lines. "New since this commit" counts every process on the followed process's commit.
- `errorMiddleware` of `@pharn-dev/phargus/express` no longer reports an error whose `status` or
  `statusCode` is 400 to 499 (CORE-1149), such as a body `express.json()` cannot parse. Any client can
  cause these, and they shared the 10 handled error lines a second with real 500s. An error that carries
  a 4xx status from an upstream call is left out too, even if the app answers 500: call
  `captureError(err)` yourself for one you want reported. Responses do not change. The Fastify, Hono and
  NestJS helpers follow the same rule; `reportNextError`, `reportError` and `wrapHandler` do not.

## [0.7.0] - 2026-12-24

Versions 0.5.0 and 0.6.0 were not published to npm. Upgrading from 0.4.0 also brings the changes
listed under 0.6.0 and 0.5.0 in `CHANGELOG.md`, which include one breaking TypeScript change (`Alert`)
and one security fix.

Version 2 of the pharn.dev payload is opt-in. Version 1 stays the default, and is unchanged, until
the end-to-end check of version 2 against the pharn.dev intake (CORE-1294) passes.

### Added

- Version 2 of the pharn.dev payload, `docs/schema/production-errors.v2.json` (CORE-1129): `batchId`,
  the same on every attempt to send a request; `sdk`, the Phargus version; and the app's own Node.js
  version instead of that of `phargus serve`. It is sent only when you set
  `PHARGUS_PHARN_SCHEMA_VERSION=2` or the `schemaVersion` option.
- Both payload schemas ship in the npm package, as `docs/schema/production-errors.v1.json` and
  `docs/schema/production-errors.v2.json` (CORE-1129); a receiver can validate against the released
  files. `npm run check:package` fails when either is missing from the tarball.
- Sample lines carry `requests`, the HTTP requests the process has received since the agent started: a
  cumulative integer, counted with or without tracing (CORE-1147). `AgentSampleLine` has the field;
  lines from older agents lack it. `CollectorListener` has a new `requests` callback, with the new
  type `CommitRequests`.
- The OTLP exporters can gzip their request bodies (CORE-1131): `compression: 'gzip'` or `'none'`, else
  `OTEL_EXPORTER_OTLP_COMPRESSION`, else `gzip` for an endpoint on `pharn.dev` and `none` for any other.
  A batch is compressed once, off the event loop, and a retry sends the same bytes.
- Phargus reads the standard OpenTelemetry variables (CORE-1132). The commit can come from
  `vcs.ref.head.revision` (or the deprecated `vcs.repository.ref.revision`) in
  `OTEL_RESOURCE_ATTRIBUTES`, after `PHARGUS_COMMIT` and before the platform variables. OTLP resources
  carry the `service.version` set there, and `toOtlpMetrics` and `toOtlpTraces` take a
  `serviceVersion`. An environment name there is never sent. The pharn.dev payload has no new field.
- `phargus serve` can export over OTLP/HTTP JSON (CORE-1128): `--otlp-endpoint <url>` or
  `OTEL_EXPORTER_OTLP_ENDPOINT`, with `OTEL_EXPORTER_OTLP_HEADERS`, sends windows as metrics and requests
  as traces to a backend, with request paths, the host name and the pid unless a pharn.dev key is set
  (`PHARGUS_PHARN_KEY` or `PHARGUS_PHARN_PREVIEW_KEY`) or the endpoint is on pharn.dev.
  `--otlp-observatory` (or `PHARGUS_OBSERVATORY=1`) with `PHARGUS_PHARN_KEY` sends them to pharn.dev
  instead, in the `metadata` profile; the key alone does not. `PHARGUS_OBSERVATORY_URL` replaces the
  address. OTLP goes to one destination: `--otlp-endpoint` next to the observatory opt-in exits 2, and the
  opt-in wins over `OTEL_EXPORTER_OTLP_ENDPOINT` with a warning. The `counts:` line then has `otlp.sent`
  and `otlp.dropped`.

### Changed

- The agent's header line carries `nodeVersion`, and every agent now writes one (CORE-1129); before,
  only a process with a commit did. With a commit from any source (`PHARGUS_COMMIT`, a revision in
  `OTEL_RESOURCE_ATTRIBUTES`, a platform variable), or a commit value the agent ignored, it is written
  at start, as before. Otherwise it is written just before the process's first sample, span or
  handled error, so a process that ends before any of them writes no header line. A
  `CollectorListener` can read it with `header`.
- The `traffic` count sent to pharn.dev, and the 100 requests the "new since this commit" alert waits
  for, come from the agent's request counter instead of from spans (CORE-1147). Both now work with
  `PHARGUS_SPAN_BUFFER=0`, and a dropped span no longer turns the count into a lower bound. With an
  older agent they are counted from spans as before. A collector that read the agent's header line
  counts from the agent's start. One that did not (it joined the stream late) counts from the first
  sample line it reads, plus the spans it read before that line.
- OTLP and pharn.dev requests carry `user-agent: phargus/<version> node/<version>` (CORE-1131); it was
  `node`. A `user-agent` in an OTLP exporter's `headers` replaces it.
- An OTLP exporter now follows `OTEL_EXPORTER_OTLP_COMPRESSION` when it is already set in the
  environment, and refuses a `content-encoding` header with a TypeError (CORE-1131): use `compression`.
- An OTLP exporter created without `serviceName` uses `OTEL_SERVICE_NAME`, or `service.name` in
  `OTEL_RESOURCE_ATTRIBUTES`, when set (CORE-1132); it was always `phargus`. Pass
  `serviceName: 'phargus'` to keep the old name. A revision in `OTEL_RESOURCE_ATTRIBUTES` now wins
  over a platform variable such as `VERCEL_GIT_COMMIT_SHA`; one that is not 7 to 40 hexadecimal
  characters is passed over for that variable.
- `phargus serve` now reads `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` (CORE-1128). An
  environment that already sets them for the app makes `phargus serve` export too, with request paths, the
  host name and the pid unless a pharn.dev key is set or the endpoint is on pharn.dev. An endpoint that is
  not an `http:` or `https:` URL (`collector:4317`), or a header list that cannot be parsed, now stops
  `phargus serve` with exit 2. If the app runs an OpenTelemetry SDK that traces its HTTP server, the
  backend has each of those requests twice, the SDK's server span and Phargus's, under the same
  `service.name` when `OTEL_SERVICE_NAME` is set for both, and the `phargus.*` metrics on top of the
  SDK's. To keep the old behaviour, give `phargus serve` an empty variable, which counts as unset:
  `node --import @pharn-dev/phargus/agent app.mjs | OTEL_EXPORTER_OTLP_ENDPOINT= npx phargus serve`.

## [0.6.0] - 2026-12-23

Version 0.5.0 was not published to npm. Upgrading from 0.4.0 also brings the changes listed under
0.5.0 in `CHANGELOG.md`, which include one breaking TypeScript change (`Alert`) and one security fix.

### Added

- `@pharn-dev/phargus/express`: two Express middlewares (CORE-1135). `errorMiddleware`, after your
  routes, passes each error a route throws or hands to `next(err)`, or that its promise rejects with
  (Express 5), to `captureError`, then to the next error handler. Only Express 5 forwards rejected
  promises: an Express 4 async handler must pass its error to `next`. `requestMiddleware`, before the
  routes, records the matched route's pattern. Express is not a dependency. CI tests Express 5;
  Express 4 was checked by hand.
- Span and error lines carry an optional `route`, the matched route's pattern as the app declares it
  (`/users/:id`), not the path of the request (CORE-1135). It is present only with the Express
  middlewares, the mount path of a mounted router is left out, and the collector keeps it. The OTLP
  export sends it with the `metadata` profile only, and pharn.dev is not sent it.
- The commit regression report compares request time per route template (CORE-1325). A route is a
  `regression` when both commits have at least 20 windows with a request of it and its median rose by
  at least 25 % and at least 5 ms; the dashboard lists it under "Since the last commit change". Each
  window keeps the median request time per template in the new optional `routes` field (at most 64
  templates), which `persist` stores, older files simply lack and `GET /windows` leaves out; the
  report has the new optional `routes` key. Requests without a template are not compared.
- Span lines in the NDJSON output carry the writer's integer `pid`, as sample, error and header
  lines do (CORE-1139). `SpanRecord` has it as an optional field; lines from older agents lack it.
- `phargus serve` prints one warning at start when `PHARGUS_PHARN_KEY` is set without `--repo-root`
  (or `PHARGUS_REPO_ROOT`): no frame then has a file or line, so pharn.dev cannot match an error to
  the commit or pull request that caused it (CORE-1141). The pharn.dev exporter counts the accepted
  requests whose errors had no in-app frame in the new `noInAppFrames`, and the dashboard's header
  shows the count, through the new `pharn` option of `createDashboardServer`.
- `countRequest()` in `@pharn-dev/phargus/pharn`: call it once per request in a Next.js app on a
  serverless function, and pharn.dev gets the commit's request count beside its errors, so the deploy
  has an error rate (CORE-1140). The count goes with the next `reportNextError`, or on its own at most
  once a minute, never one network request per request. The payload schema is unchanged. The count is
  approximate: an instance reclaimed before its next send loses its last counts, and two calls in
  one request count it twice (`docs/LIMITS.md` section 7).
- `profile: 'metadata'` on both OTLP exporters, `toOtlpMetrics` and `toOtlpTraces` (CORE-1130): no
  `url.path`, `host.name` or `process.pid`, and a span named by its method, plus its route template
  (also `http.route`) when it has one that does not look private (an email address, a query, a UUID, a
  long number, a random token). A `commit` that is not 7 to 40 hexadecimal characters is left out. A
  `serviceInstanceId` that is not a UUID of version 4, 5, 7 or 8 goes as a UUID made from its SHA-256
  (versions 1 and 6 can hold the machine's MAC address). The default profile is unchanged. The README
  lists what each profile sends.
- `PHARGUS_REPO_SUBDIR`, and `phargus serve --repo-subdir <dir>`, for an app in a folder of a
  monorepo (CORE-1148): with `apps/web`, every in-app frame `path` starts with `apps/web/`, so it
  names the file from the root of the repository. `phargus serve` (with `--repo-root`) and
  `reportNextError` both apply it. A bad value (a leading `/`, a `..`, over 200 characters, a
  character pharn.dev does not accept in a path) gives one warning, and the paths stay as they were.
  Turning it on changes the signature of every error with an in-app frame, so those errors are
  regrouped once.

### Changed

- Once a process has a pharn.dev key, every OTLP exporter in it uses the `metadata` profile, whatever
  its endpoint and `profile` option (CORE-1130). That is a key in `PHARGUS_PHARN_KEY` or
  `PHARGUS_PHARN_PREVIEW_KEY`, also when it is set after the exporter was created, or one passed to
  `createPharnExporter`, `createPharnSender` or `reportNextError`. An exporter that sends to another
  backend from such a process no longer sends `url.path`, `host.name` and `process.pid`. An endpoint
  on `pharn.dev` forces the profile too.
- The pharn.dev link does not send an error's class name, code or function name that looks like a
  random token (CORE-1130). An error with such a class name is not sent and counts in
  `pharn.dropped`; a code or function name is left out. A name made of words and numbers
  (`Base64ToUtf8ConversionError`) is sent.
- Requests are counted for the same process as errors (CORE-1139). When several processes write to
  one stream (`node:cluster`, forked children), the collector follows the first `pid` it sees, but
  it kept the spans of all of them: with 4 workers the `traffic` count sent to pharn.dev was about
  4 times too high for the errors beside it. Spans of other processes are now skipped as
  `other-process`, counted in `collector.ignored` and named in the process warning, so they also
  leave the waterfall, `collector.spans`, the request time per route and the OTLP traces, and no
  longer count towards the 100 requests that the "new since this commit" alert waits for. If the
  followed process serves no HTTP, as a cluster primary does, no request is kept and that alert
  never fires; `docs/LIMITS.md` section 2 shows how to follow a worker. Spans without a `pid` are
  counted as before.
- `captureError` writes the same error object once per request or `runWithTrace` call (CORE-1135). A
  repeat writes nothing and does not count in `dropped.errors`.

### Fixed

- The pharn.dev link counts a request as sent once the intake answers 2xx, even when the answer's
  body then fails to arrive; before, the same errors were sent again (CORE-1141).
- The pharn.dev link keeps the status of any other answer whose body then fails to arrive
  (CORE-1140). Before, a refused key (401 or 403), a redirect or another 4xx was then taken for a
  network failure: the same errors were sent again, and a refused key did not pause the link.

## [0.5.0] - 2026-12-23

### Added

- `phargus serve --rules <file>` runs your own rules over the closed windows and raises their
  findings as alerts, on stderr and on the dashboard (CORE-1324). A `.js` file is one rule; a
  `.json` file sets up bundled ones. Rules run in the `isolated-vm` sandbox, which you install with
  `npm install isolated-vm`; a rule that cannot be used, or a missing `isolated-vm`, exits with
  code 2 at start. A slow or endless rule never holds back the windows, and one that fails 3 times
  in a row is turned off. For library users it is the collector's new `rules` option, with
  `onRuleError` and the counters `collector.rules`; the alerts go to every sink.
- Collector windows keep the event-loop `min` and `p50` and the GC counts by kind (`gc.kinds`:
  `minor`, `major`, `incremental`, `weakcb`) that the agent already writes on its sample line
  (CORE-1323). `min` and `p50` are the largest of the samples' values, like `max` and `p99`; the
  kinds are sums. Alert rules and `--alert` take `eventLoop.min`, `eventLoop.p50` and
  `gc.kinds.<kind>`; the OTLP export has the gauges `phargus.event_loop.lag.min` and
  `phargus.event_loop.lag.p50` and the sums `phargus.gc.kinds.<kind>`; the dashboard's GC card
  shows the counts by kind. The three fields are optional in `AggregatedWindow`: a window restored
  from a file written by 0.4.x or earlier lacks them, alert rules then read 0 and the OTLP export
  sends no data point.
- The dashboard can show a picked time range instead of the latest window (CORE-1326): drag across
  any sparkline, or move the two handles under "Time range" with the pointer or the keyboard. Every
  card then shows the figures of the picked windows: the highest window p99 and maximum lag, peak
  heap and RSS, summed GC (counts by kind included) and backpressure, and merged call sites. Live
  updates keep arriving, and "Back to live" returns to the latest window. With `--persist`, "Load
  older windows" fetches up to 300 earlier windows at a time from the file, through the new
  `GET /windows?before=<ms>` (same `Host`, cross-origin and token checks as `/events`) and
  `collector.persistence.readBefore()`.
- `phargus serve` shows the functions V8 deoptimized when the app runs with `node --trace-deopt`
  (CORE-1322). Each collector window counts the bailout lines in the new optional `deopts` field:
  `count`, the top 5 `functions` with a count and the latest reason, and `dropped`, the bailouts
  credited to no function (at most 64 names are tracked). The dashboard has a Deoptimizations
  list. The lines still pass through to stdout and still count in `decoder.invalid`. For library
  users it is the `deopts` option of `createNdjsonDecoder`, off by default. It is not an alert
  metric and not in the OTLP export.

### Changed

- **Breaking (TypeScript):** `Alert` has a new member, `RuleAlert` (`kind: 'rule'`). Code that took
  `'kind' in alert` to mean a new-since-commit alert must also check
  `alert.kind === 'new-since-commit'` (CORE-1324).

### Fixed

- The plugin runner's sandbox child ignores `SIGINT` and `SIGTERM`, so Ctrl-C on the whole process
  group no longer reports the sandbox as crashed. It still ends with its host (CORE-1324).
- The sandbox child no longer outlives a killed host when a rule is stuck in a V8 call that the
  timeout cannot interrupt (CORE-1324).
- The bundled event-loop-lag and heap-growth rules count only adjacent windows, as alert rules do, and
  heap growth is no longer flagged after a window that holds only errors (CORE-1324).
- A rule's compile error names the line and column of the rule's own text (CORE-1324).

### Security

- The dashboard answers `403` to a request to `/events` or `/windows` that a browser marks as coming
  from another site or origin (`Sec-Fetch-Site`). A foreign page could open event streams with
  no-cors requests, which carry no `Origin` (CORE-1326).

## [0.4.0] - 2026-12-14

### Added

- `collector.regression` compares the running commit with the previous one, over the windows the
  collector keeps (CORE-529): the median event-loop p99 and the median heap after GC, each with the
  two commits, the two values and how many windows each was taken over. A measure is a
  `regression` when it rose by at least 25 % and 5 ms (p99) or 16 MiB (heap), and
  `not-enough-data` while either commit has fewer than 20 windows. It is advisory and goes to no
  alert sink; a new `regression` listener event and dashboard event carry it. The dashboard lists
  it and marks each commit change on its sparklines. Request time per route is not compared: spans
  carry no route template. `docs/LIMITS.md` section 10 states what a regression cannot tell you.
- `phargus serve --persist <file>` (or `PHARGUS_PERSIST`) turns on the collector's disk
  persistence: each closed window is appended to `<file>` (at most 16 MiB, mode `0600`)
  and the windows are restored from it when the input starts, so a `phargus serve` that restarts
  on each deploy keeps the previous commit's windows and the "new since this commit" alert and the
  runtime regression report can fire. A path that is not a file in an existing directory exits 1
  before anything binds; the `counts:` line adds `collector.persistDropped` and
  `collector.persistFailed`. The new `collector.restore()` restores the file before the first
  `consume()`; `phargus serve` awaits it before the dashboard listens, so an early client's replay
  holds the restored windows.

- The OTLP exporters take `retries` and `backoffMs`, named and validated as in the webhook sink
  (CORE-602). A batch is sent again after a 429, 502, 503 or 504, a network error or a timeout;
  the wait doubles from `backoffMs` with jitter and a `Retry-After` header replaces it (one longer
  than `timeoutMs` fails the batch at once). Still one request open at a time; `close()` ends a
  waiting retry. A failed batch is reported once, after its last attempt. A 2xx answer with a
  populated `partialSuccess` is never retried: it is counted in the new `partialBatches` and
  `rejectedItems` and reported once, without the server's message.
- "New since this commit" (CORE-528): the collector raises one alert, `kind: 'new-since-commit'`,
  when an error signature is seen on a commit and was not seen on the previous one, once the new
  commit has served 100 requests. It names the signature, class, commit, previous commit and request
  count, with no message and no path, and goes to every sink, the webhook included. No rule or
  option turns it on. The collector remembers the current and previous commits' signatures; with
  `persist` they survive a restart (rebuilt from the restored windows), without it the first commit
  after a restart is a baseline that raises nothing and a later alert says `memory: "since-start"`.
  Nothing new is sent to pharn.dev. New types `ThresholdAlert` and `NewSinceCommitAlert`;
  `docs/LIMITS.md` says what one collector cannot see.

### Changed

- `Alert` is now `ThresholdAlert | NewSinceCommitAlert` (CORE-528). A threshold alert's fields are
  unchanged and it still has no `kind`; TypeScript code that reads `ruleId`, `metric`, `threshold`
  or `observed` narrows first, for example with `'kind' in alert`. The `phargus serve` stderr line
  and the dashboard's Alerts panel show the new kind.
- `mapErrorFramesInProcess` keeps decoded source maps between calls (CORE-601), so a serverless
  function parses a chunk's map once instead of once per error, and concurrent errors share one
  load. The cache is bounded (128 maps, an estimated 32 MiB of heap, least recently used out
  first), keyed by resolved root, `maxFileBytes` and built file, and a built file that changed on
  disk is read again. A loaded map no longer holds `sourcesContent`.

- OTLP export now retries by default (`retries: 2`, `backoffMs: 1000`) instead of sending each
  batch once, and a 2xx answer with a `partialSuccess` is no longer counted as a full success in
  `exportedItems` (CORE-602). A retry after a timeout, a 502 or a 504 can deliver a batch twice,
  and a metric sent with delta temporality is then counted twice. Pass `retries: 0` to keep the
  previous at-most-once behaviour. `docs/LIMITS.md` states the limit.

### Fixed

- When the stdout reader goes away, the app's own stdout errors end the process as they do without
  the agent (CORE-600). The agent no longer leaves `error` listeners on `process.stdout` after it
  turns off, and no longer ends `process.stdout`.

## [0.3.1] - 2026-12-01

### Added

- The pharn.dev link says how much traffic each commit served, so "no errors since the deploy" can
  be told from "no requests since the deploy" (CORE-527). Each interval's request now carries an
  optional `traffic` list: per commit, `requests` (spans the collector received, one per incoming
  HTTP request) and `dropped` (spans the agent dropped), with `lowerBound: true` when `dropped` is
  above 0. Counts only: no path, method or status. A commit that served requests and raised no
  error is still sent, once per interval, with an empty `groups` list; a process with no request
  data (no HTTP, or none in the interval) sends no `traffic` entry rather than 0. Counted in
  `phargus serve` from the spans and drop counters the agent already writes: no new work in the
  agent. `docs/schema/production-errors.v1.json` stays version 1: `traffic` is optional and
  `groups` may now be empty. New types `PharnPayloadTraffic` and `PharnTrafficInput`;
  `buildPharnPayload` takes the counts as an optional third argument.
- A Next.js server error's frames can be mapped inside the function that threw (CORE-550). Next
  writes a `.map` next to every server chunk, but `output: 'standalone'` and a Vercel function leave
  them out; `addNextServerSourceMapsToTraces(distDir)`, run from `next.config`'s
  `compiler.runAfterProductionCompile`, adds each traced chunk's map to Next's file traces and strips
  its `sourcesContent`. `mapErrorFramesInProcess(frames)` then maps frames in the calling process
  (no worker pool, no `phargus serve`) to the repository path and line, and leaves a frame it cannot
  map at its built position with `unmapped: true`; `reportNextError` now maps its frames with it, so
  an error sent from a function names `lib/thrower.ts` and its line. Both are new exports of
  `@pharn-dev/phargus/analyzer`, with `DEFAULT_MAX_IN_PROCESS_MAP_BYTES` (8 MiB). Checked on Next.js
  16.4.6 under `output: 'standalone'` and on a Vercel preview deployment (`docs/LIMITS.md` section 8).
- A Next.js error on a serverless function reaches pharn.dev. `reportNextError(error, request,
context)` from `@pharn-dev/phargus/pharn`, called in `onRequestError` in `instrumentation.ts`,
  builds the allow-listed payload for that one error and starts one request without making the
  hook wait: the promise goes to the platform's `waitUntil` (`@vercel/request-context`, no
  dependency), else it runs on its own with a 5 s timeout, so a route handler's 500 is not delayed.
  It reads `PHARGUS_PHARN_KEY` (no key: nothing sent, no `fetch`), takes the commit from
  `VERCEL_GIT_COMMIT_SHA` (or `PHARGUS_COMMIT`), sends frames mapped in-process where the chunk's
  map was shipped and otherwise at their built position flagged `unmapped`, sends nothing from a
  non-production `VERCEL_ENV` unless `PHARGUS_PHARN_PREVIEW_KEY` is set, keeps at most 10 requests in flight, and never throws. It does not need
  `@pharn-dev/phargus/agent`, so no sampler or request tracing starts. `examples/nextjs-app/serverless`
  is a real Next.js 16 app showing it, installed on its own.
- An optional link sends error groups to pharn.dev. It is off until a key is set: `phargus serve`
  reads `PHARGUS_PHARN_KEY` (and `PHARGUS_PHARN_URL` for a test intake) from the environment, and
  the agent ignores both. Every 10 seconds it sends one request with the errors seen since the last,
  grouped by signature: per group the class, code, origin, frames (repository-relative path, line,
  column, function, and `unmapped`; a frame that is not in-app is sent with its function name
  only), commit, count, first and last seen, and once the Node.js version. Never the message, stack
  text, request paths or absolute paths: the payload is built from an allow-list and matches
  `docs/schema/production-errors.v1.json`, the schema pharn.dev validates. HTTPS only (`http:` to
  loopback for tests), no redirects, the key only in an `Authorization` header, a bounded queue with
  retries and backoff, a 5-minute pause after a 401 or 403 (reported once), and `pharn.dropped` on
  the `counts:` line. New entry point `@pharn-dev/phargus/pharn`: `createPharnExporter` (the
  collector listener), `createPharnSender` and `buildPharnPayload` (for an in-process reporter),
  `DEFAULT_PHARN_URL`. A collector listener can now take an `error` callback, called for every error
  the collector keeps, not only the 10 a window lists. A test reads the built agent and fails if it
  holds code that opens a connection.
- An error has a signature that survives a deploy. Every error a collector window lists carries
  `signature`: `v1:` and the SHA-256 of its class and the repository path and function name of its
  3 innermost in-app frames, with no line, column, message or `code`, so an edit above a frame keeps
  it and a renamed function gets a new one. Without in-app frames (a collector with no repository
  root) it falls back to file basenames. A weak signature carries `signatureFlags` (`anonymous`,
  `unmapped`, `no-in-app-frames`); windows read back from disk get it recomputed. The algorithm is
  specified in `docs/API.md` so a receiver can recompute it, and `docs/LIMITS.md` says when two
  bugs merge and one splits. New collector exports: `errorSignature`, `groupErrors` (count, first
  and last seen per signature) and types `ErrorSignature`, `ErrorSignatureFlag`, `ErrorGroup`,
  `SignableError`.
- Error frames name the source file and line, not the built file. The collector maps each error's
  frames through source maps, off its stream pipeline: `createCollector({ symbolizeErrorFrames })`
  takes a function, and `createErrorFrameSymbolizer({ repoRoot })` from
  `@pharn-dev/phargus/analyzer` builds one that runs on the symbolization worker, with its caps
  (32 MiB per built file or map by default, `DEFAULT_MAX_ERROR_MAP_BYTES`) and reads confined to the
  repository root. `phargus serve --repo-root <dir>` (or `PHARGUS_REPO_ROOT`) turns it on. Each
  frame then carries `inApp`, a repository-relative `path` (in-app frames only: never a full path)
  and, when it could not be mapped, `unmapped: true` with its built position kept. A map whose
  source lies outside the root is refused, a malformed map costs only its own file's frames, and a
  dependency, a file outside the root or a Node internal frame is `inApp: false`. A symbolizer
  failure keeps the error with the agent's frames and counts it (`collector.symbolization`,
  `collector.symbolizeFailed` on the `counts:` line). New exports: `createErrorFrameSymbolizer`,
  `DEFAULT_MAX_ERROR_MAP_BYTES`, `ErrorFrameSymbolizer`, `ErrorFrameSymbolizerOptions` (analyzer),
  and types `ErrorFrame`, `SymbolizeErrorFrames`, `ErrorSymbolization` (collector).
- `captureError(error)` (agent) reports an error your application handled: it writes the same
  `error` line as an uncaught exception, with origin `handled` and the `traceId` of the request in
  progress, so a framework's 500 is tied to the error behind it. It accepts any value (a non-`Error`
  is recorded by its type), never throws, does nothing while the agent is not running, and queues
  the line in the agent's non-blocking output instead of writing it synchronously. At most 10
  handled error lines are written per second; the rest are counted in the sample line's
  `dropped.errors` (present once above 0), which collector windows keep and the dashboard shows.
  The collector accepts origin `handled`. `docs/API.md` and the README give recipes for an Express
  error middleware, a Fastify `onError` hook and a Next.js `onRequestError` in `instrumentation.ts`;
  `examples/express-app` now reports its `GET /error` through an Express-shaped error middleware,
  and new `examples/fastify-app` and `examples/nextjs-app` cover the other two, without installing
  any framework.

- Every window and span names the commit its process runs. The agent reads `PHARGUS_COMMIT` once at
  start, or else the first of `VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`,
  `RAILWAY_GIT_COMMIT_SHA`, `HEROKU_BUILD_COMMIT` and `HEROKU_SLUG_COMMIT` that is set, and writes it
  in one header line (`{"type":"header","pid":…,"commit":"…"}`) before any other line. A value that
  is not 7 to 40 hexadecimal characters is ignored, counted (`commitIgnored`) and warned about on
  stderr; the agent never runs `git` or reads `.git`, and with no variable set no header line is
  written. The collector attaches the commit to windows and spans (`commit`), the dashboard header
  shows the short sha or "commit unknown", and OTLP resources carry it as `vcs.ref.head.revision`.
- The agent records uncaught exceptions and unhandled rejections. Each one becomes one NDJSON line
  with `type: "error"`: `class`, `code` (only when it is letters, digits and `_`), `origin`
  (`uncaught` or `rejection`), up to 32 `frames` (`file`, `line`, `column`, `function`) parsed from
  the stack string, the `traceId` of the request in progress, `pid` and `timestamp`. It is written
  synchronously, so it reaches the output before the process exits. The agent listens on
  `uncaughtExceptionMonitor` only: whether the process dies, its exit code and its stderr do not
  change. The message is left out unless `PHARGUS_ERROR_MESSAGES=1` (config key `errorMessages`).
  Collector windows carry an `errors` field (`count` and the first 10 errors) when they received
  any (each error with the run's `commit`), persisted windows keep it, and the dashboard lists them. New types: `ErrorRecord`,
  `ErrorFrame`, `ErrorOrigin` (agent), `WindowError`, `WindowErrors` (collector).

### Fixed

- A process that was stopped and resumed (`SIGSTOP`, a paused container, a suspended serverless
  instance) no longer reports the stop as event-loop delay, and an event-loop alert no longer fires
  on every resume. When the time since the agent's previous sample is longer than
  `max(5 × PHARGUS_INTERVAL_MS, 1 s)`, the event loop spent more than half of it idle and the
  process used less CPU time than half of it, the sample carries `suspendedMs` (the gap minus the
  interval) and zero `eventLoop` figures. A busy loop, however long, stays event-loop delay: its
  loop is not idle. The collector leaves such
  samples out of a window's event-loop figures and counts them in the window's new optional
  `suspended: { count, totalMs }` field, which persisted windows keep. See `docs/LIMITS.md` §9.
- A stall that began right after a sampler tick, or was due with it, could vanish from every
  sample: reading the event-loop histogram resets the timestamp its own timer measures from, so a
  read that ran before that timer had recorded the stall dropped it. Above a 20 ms interval a tick
  now reads its samplers only once the histogram's timer has recorded after it (or after a stall
  that made the read late), checking every 20 ms for at most 200 ms.
- On Windows with stdout a pipe, an uncaught exception that came while the agent's own stdout
  writer had a sample line in flight lost its `error` line: the line was queued behind the sample
  and the process exited first. Since the sampler change above, samples are written at the moment
  an app's timer is likely to throw, so this happened often. The error line is now written at once
  and lands whole before or after the line in flight; it is still queued behind a line only
  part-written. See `docs/LIMITS.md` §1 and §3 for what remains (`process.stdout` with bytes queued by a
  slow reader, and a Windows pipe whose reader has stopped).

## [0.3.0] - 2026-11-24

### Added

- A file output now has a size bound: `PHARGUS_OUTPUT_MAX_BYTES` (config key `outputMaxBytes`,
  default 64 MiB, `0` = no bound). Before a line would take the file past it, the agent renames it
  to `<file>.1`, replacing an older one, and continues in a new file created with mode `0600`, so
  at most twice the bound is on disk and no line is split. Rotation uses asynchronous file calls
  only; a failed rename disables the agent with one `[phargus] agent disabled: ...` line. Under
  `--permission` a file output now also needs `--allow-fs-write=<file>.1` and
  `--allow-fs-read=<file>` (see `docs/PERMISSIONS.md`).
- `PHARGUS_SPAN_BUFFER` (config key `spanBuffer`, 0 to 65536, default 1024) sets how many spans the
  agent keeps per sampling interval; the rest are counted in `dropped.spans`. `0` turns HTTP
  tracing off and keeps the samplers and the backpressure probe: nothing is patched or subscribed,
  no span line is written, and `currentTraceId()` returns `undefined`. The variable is read before
  anything is patched, like `PHARGUS_ENABLED`; an invalid value disables the agent with a message
  naming it. `bench/overhead.mjs` has a `notrace` variant (the agent with `PHARGUS_SPAN_BUFFER=0`).
- `phargus serve --alert '<metric><op><threshold>[:<windows>]'` raises collector alerts from the
  command line, for example `--alert 'eventLoop.p99>50ms:3'` or `--alert 'memory.rssLast>=512MiB'`.
  The flag is repeatable, the rule id is its text, and the threshold takes `ms`/`s` for time
  metrics and `MiB`/`GiB` for memory metrics. Each rule prints one stderr line when it fires and
  one when it resolves, and the dashboard's Alerts panel shows them. A bad rule is a usage error
  (exit 2) that quotes it; an unknown metric lists the valid names.
- Each dashboard card now shows the recent trend, not only the last value: the page keeps the last
  300 windows it received and draws an inline SVG sparkline of event loop p99, heap used and RSS,
  GC total pause, and backpressure total stall, labelled with the line's maximum. Sparkline redraws
  are coalesced to one per animation frame, and a reconnect refills the lines from the new replay.
- The agent's drop counters now reach the user: each collector window carries
  `dropped: { samples, spans }` from its last sample (missing or malformed counts as 0; persisted
  windows without the field restore with zeros), the dashboard header shows "agent dropped N
  samples, M spans" when either is above 0 and the waterfall notes that older requests may be
  missing, and the `counts:` line of `phargus serve` adds `agent.droppedSamples` and
  `agent.droppedSpans`. OTLP metrics are unchanged.
- Collector windows now keep where writes stalled: `backpressure.hotspots` holds the top 5 call
  sites by total stall, merged by site across the window's samples (at most 64 distinct sites
  tracked per window, sites cut to 256 characters). A sample with missing or malformed hotspots
  still counts. Persisted windows carry the field (older lines restore with an empty list), and
  the dashboard has a Backpressure section with the latest window's stalls and call sites. OTLP
  metrics are unchanged.
- The dashboard says when its data is stale: each card shows the end time of the window on
  display, and after `max(3 × window length, 5 s)` without a new window the status reads
  `stale: no data for N s` (counting up, in the error style) until the next window arrives. A
  disconnected stream still shows `reconnecting`. `docs/LIMITS.md` §2 explains why the figures are
  one window behind.
- `phargus serve` now passes the app's own output through: when reading stdin, every line that
  is not agent data (plain text and JSON log lines) is written to its stdout in input order,
  instead of disappearing. `--no-passthrough` turns it off; a file input never echoes. Output is
  bounded at 1 MiB waiting (further lines are dropped and counted as `passthrough.dropped`), and
  a closed stdout stops the passthrough with one stderr line. `createNdjsonDecoder` gets
  `agentOnly: true`, which skips non-agent JSON objects as `foreign` (a new counter and
  `onSkipped` reason with the raw line); the `counts:` line gains `decoder.foreign` and
  `passthrough.dropped`.
- A request that closes before its response finishes (client disconnect, `res.destroy()`, a
  timeout) now leaves a span with `aborted: true`; the dashboard waterfall shows it as an error
  marked "aborted", and OTLP export sets its status to error.
- A request that continues a W3C `traceparent` now keeps its parent-id: the span line carries it
  as `parentSpanId` (lowercased), and OTLP export sets the span's `parentSpanId`, so the span is
  no longer exported as a root. Spans of requests without a valid header have no `parentSpanId`.

### Changed

- The agent's sample line no longer carries `heapSpaces` (V8 heap space statistics): nothing in
  the collector, dashboard, OTLP export or CLI reads it, and it was about 1.6 KB of a 2 KB line. A
  line with no backpressure hotspots is now about 450 bytes. `sampleHeapSpaces()` is still
  exported with the same shape, and the collector still accepts lines from older agents that
  carry the field.
- A window persistence failure (restore, append or compaction) no longer rejects
  `collector.consume()` or stops the pipeline: it is counted in `collector.persistence.failed` and
  reported as one `PhargusPersistenceWarning` per run of consecutive failures, and windows and
  alerts carry on. `persist.maxBytes` now caps the file: compaction keeps the newest windows that
  fit in half of it, so the file is rewritten rarely. Compaction writes `<file>.compact.tmp`, so
  grant `--allow-fs-write` for that path too (`docs/PERMISSIONS.md`).
- The collector no longer adds samples from several processes on one stream (a `node:cluster`
  app, forked children) into one window: each `consume()` run follows the first sample `pid` it
  sees, skips samples from other processes as the new `IgnoredReason` `other-process` (counted in
  `collector.ignored`, passed to `onIgnored`), and emits one process warning saying how many
  other processes it skipped. Samples without a `pid` and all spans are kept as before.
- One bounded drop-oldest queue (`src/agent/bounded-queue.ts`) now serves the agent exporter, the
  collector's ring buffers and persistence queue, the dashboard's SSE client and the OTLP batch
  queue, replacing four separate implementations. It grows to its capacity on demand, so a large
  bound costs nothing until used. `createRingBuffer` keeps its type and behaviour.
- `summarizeHeapSnapshot`, `diffHeapSnapshots` and `symbolizeStackFrames` no longer re-check the
  shape of their worker's reply; the inputs are still checked before any worker runs. The `pool`
  option is meant for a pool from `createHeapSnapshotPool()` or `createSymbolizationPool()`: a pool
  running some other worker now gets that worker's reply back as is.
- An OTLP batch that cannot be encoded now fails as a whole: it counts as one failed batch and all
  its items in `failedItems`, reported once through `onError`. The exporters no longer re-encode
  item by item to send the rest, since the collector already rejects malformed spans. The metrics
  and trace exporters now share one implementation; their options, counters and types are
  unchanged.
- `WindowStore.append()` (from `createWindowStore`) no longer queues overlapping calls: call it
  again only once the previous call settled. The collector's persistence queue already appends one
  window at a time. `release()` and `close()` close the file once a pending write finishes. The
  collector now validates `windowMs` and the alert rules once, in `createCollector`, instead of on
  every `consume()`.
- The agent's prototype patches (`write` on `Writable`, `Duplex` and `OutgoingMessage`, `emit` on
  the HTTP and HTTPS `Server`) are installed once and never removed. When the agent disables
  itself they stay in place and are inert: they call the original with the same `this` and
  arguments and return its result, so a wrapper another library installed on top keeps working.
  The `globalThis` registries that let an ESM and a CJS copy share one set of wrappers, the
  identity-guarded restore and the peeling of dead wrapper layers are gone: only the copy that
  starts the agent patches, and the start-once flag is the agent's only `globalThis` entry.
- Tests: the integration suites share one harness, `test/support.ts`, and `npm test` builds
  `dist/` once per run in a Vitest global setup when it is older than `src/`. The cross-process
  build lock each suite carried is gone. Test files, test names and assertions are unchanged.

### Removed

- **Breaking:** `createSinks`, `SinkConfig` and `SinkInput` are gone from
  `@pharn-dev/phargus/collector`, and the collector's `sinks` option takes ready sinks only, built
  with `createStdoutSink`, `createFileSink` or `createWebhookSink`. A configuration object in
  `sinks` now throws a `TypeError` from `createCollector` that names the factory to use. Pass
  `onError` to the factory for a sink's delivery failures; `onSinkError` still sees a `send()` that
  rejects or a `close()` that fails. Before and after:

  ```js
  // before
  createCollector({ windowMs, capacity, sinks: [{ type: 'webhook', url }] });
  // after
  createCollector({ windowMs, capacity, sinks: [createWebhookSink({ url })] });
  ```

- **Breaking:** the deprecated dashboard login link `/?token=<token>` is gone, along with its
  `PHARGUS_DEP_TOKEN_QUERY` warning. A `?token=` query is no longer a credential: `GET /?token=…`
  answers `401` and sets no cookie. Open `/login#token=<token>` in a browser, or send
  `Authorization: Bearer <token>`.
- **Breaking:** `@pharn-dev/phargus/agent` no longer exports the agent's own wiring, configuration
  and permission internals. Importing the subpath starts the agent, so these were never safe to use
  next to it (a second controller doubles the observers; `createNdjsonExporter(process.stdout).stop()`
  ends the app's stdout). Removed runtime exports: `createSamplerController`,
  `createNdjsonExporter`, `createEventLoopSampler`, `createGcSampler`, `createBackpressureProbe`,
  `loadAgentConfig`, `defaultAgentConfig`, `PhargusConfigError`, `assertPermission`,
  `checkPermission`, `isPermissionModelEnabled`, `sampleMemory`,
  `DEFAULT_ALLOCATION_SAMPLING_INTERVAL`, `DEFAULT_ALLOCATION_SAMPLING_DURATION_MS` and
  `DEFAULT_ALLOCATION_SITE_LIMIT` (the `sampleAllocations` defaults, 32768 bytes, 1000 ms and 20
  sites, are in `docs/API.md`). Their types go with them: `SamplerController`, `NdjsonExporter`,
  `NdjsonExporterOptions`, `EventLoopSampler`, `EventLoopSamplerOptions`, `GcSampler`,
  `BackpressureProbe`, `BackpressureProbeOptions`, `LoadAgentConfigOptions`, `AgentConfig`,
  `PermissionCheck` and `PermissionScope`. The agent keeps ten runtime exports: `currentTraceId`,
  `runWithTrace`, `takeHeapSnapshot`, `sampleAllocations`, `sampleHeapSpaces`, `createDeoptParser`,
  `ANONYMOUS_FUNCTION`, `DEPENDENT_CODE_KIND`, `PhargusPermissionError` and `SPAN_RECORD_TYPE`, and
  the output-format types. To check a permission grant, use Node's `process.permission.has()`.
- **Breaking:** the agent no longer reads `phargus.config.js`, and `PHARGUS_CONFIG` accepts a
  `.json` path only. Move the settings to `phargus.config.json` (same keys). A config file is now
  parsed, never executed: a `phargus.config.js` in the working directory prints one warning naming
  `phargus.config.json`, and `PHARGUS_CONFIG=settings.js` disables the agent with the
  "unsupported extension" message. The unknown-variable warning lists the valid `PHARGUS_*` names
  instead of guessing one ("did you mean").
- **Breaking:** the deprecated OTLP exporter option `queueCapacity` is gone from
  `OtlpExporterOptions` (and so from `createOtlpMetricsExporter` and `createOtlpTraceExporter`).
  It bounded nothing; use `maxQueueSize`, counted in items. An untyped caller that still passes it
  is not refused: the value is ignored.
- Internal agent code that nothing in production called: the span buffer's `push()` and its
  string fallbacks for ids and paths the tracer never produces (the buffer is now fixed-size),
  `newSpanId`, the `span-export` layer and `toSpanRecord` (folded into the agent's export wiring),
  the event loop sampler's `resolution` option (always 10 ms), the exporter's `spanQueueBound`
  option and `dropped` total. Six one-importer files are folded into their importer. No public
  export or output line changes.

### Fixed

- On Windows, with output on stdout and stdout a pipe, a stalled reader no longer stops the app. Node
  writes a stdout pipe synchronously there, so the agent now writes that pipe itself with
  asynchronous `fs.write` (libuv's thread pool) instead of through `process.stdout`; its bounded
  lanes drop and count lines as on Linux and macOS. While the reader is stalled, one thread-pool
  thread waits on the pipe (see `docs/LIMITS.md`).
- `phargus --help` (and `--version`) now win over a bad flag: `phargus --bogus --help` prints the
  usage and exits 0 instead of exiting 2.
- `phargus serve <directory>` fails before the dashboard binds, with
  `cannot read input file "<path>": EISDIR` and exit 1, instead of printing the dashboard URL and
  then failing on the first read.
- Docs: the README's V8 row names `/agent` for `takeHeapSnapshot`, `sampleAllocations` and
  `createDeoptParser`; `docs/API.md` says `runWithTrace` always starts a fresh trace id and that
  importing `/agent` starts the agent unless `PHARGUS_ENABLED=false`; `FEATURES.md` marks event
  loop min/p50 and GC counts by kind as stopping at the sample line and documents how window `p99`
  and `mean` are computed; `FEATURES.md`, `ARCHITECTURE.md` and the README diagram no longer show
  the plugin runner fed by the collector; the OTLP resource notes say `host.name` and
  `process.pid` describe the exporter's process; `docs/PERMISSIONS.md` says `sampleAllocations`
  needs `--allow-inspector` and is refused on Node 22.
- The backpressure probe names each stall by its own call site instead of caching the first
  stall's site per stream, so stalls from different code on one keep-alive socket, shared log
  stream or database connection are separate hotspots. A sampling window makes at most 32 stack
  captures; later stalls in the window are named by the stream's constructor (for example
  `ServerResponse`), so a server whose responses stall no longer pays a stack capture per request.
- The dashboard waterfall rebuilds at most once per animation frame instead of once per span event,
  so a page load that replays 1,024 spans builds it once; an aborted span keeps its "aborted" marker
  when later spans arrive; the stream reader no longer builds a promise chain that grows for as long
  as the tab stays open; and the embedded layout function survives a minifier renaming it.
- `diffHeapSnapshots` now shows what shrank as well as what grew: it leaves out types whose count
  and self size did not change and ranks the rest by absolute self-size change, so a type that
  lost objects is no longer cut off below the unchanged rows.
- Rule sandbox edges: `loadRulesDirectory` reports a rule file over 1 MiB as a
  `RULE_FILE_UNREADABLE` failure without reading it, and a run's watchdog now starts only once the
  sandbox child has loaded `isolated-vm`, so a cold first run with a short `timeoutMs` is no longer
  timed on process start-up (a child that does not start within 10 s fails as
  `PHARGUS_SANDBOX_CRASHED`). `docs/THREAT-MODEL.md` D2 now says a rule that exhausts memory ends
  as `PHARGUS_RULE_MEMORY_LIMIT`, `PHARGUS_RULE_TIMEOUT` or `PHARGUS_SANDBOX_CRASHED`.
- One sample line dated in the future, or a host clock stepping back, no longer stops all windows
  and alerts until the collector restarts. A sample whose `timestamp` is not a safe integer or is
  more than 24 hours ahead of the collector's clock is now `malformed` and counted in
  `collector.ignored`, and a sample more than 60 windows older than the open window restarts
  aggregation at its time instead of being counted as `late`.
- HTTP tracing no longer pins `EventEmitter.prototype.emit` for HTTP and HTTPS servers: a later replacement (`node:domain`, other instrumentation) is now reached, so a domain catches a server's `'error'` again.
- A span's path is now the path the client requested, read when the request starts, so a framework
  that rewrites `req.url` (an Express mounted router) no longer changes it. It is cut to its first
  256 characters, so a long URL cannot grow a span line past a few hundred bytes.
- A backpressure stall that ends with `finish` or `close` instead of `drain` (a
  `res.write(big)` followed by `res.end()`, or a client that disconnects mid-stall) now reports
  its duration in `totalStall`, `maxStall` and its hotspot instead of 0.
- A preloaded agent (`--import` or `--require`) now starts in the main thread only, so worker
  threads no longer each start their own agent and write extra sample lines. Every sample line now
  carries the writer's integer `pid`; forked and cluster children each still run their own agent.
- Off means off: with `PHARGUS_ENABLED=false` (or `0`) or `PHARGUS_OUTPUT=none` the agent no longer
  patches `http.Server.prototype.emit` for a moment or executes `phargus.config.js`, and an agent
  that disables itself (for example after an output error) also disables its `AsyncLocalStorage`,
  so `currentTraceId()` is `undefined` everywhere and Node 22 stops paying for its async hooks.
- The stdout alert sink keeps delivering when its stream is backed up: after a `write()` that
  returned `false` it no longer waits for a `drain` that had already fired, so later alerts are
  written and `close()`, `collector.close()` and `consume()` resolve again.
- The collector stores a `type: "span"` record as a span only when it has the agent's span shape
  (hex `traceId` and `spanId`, string `name`, `method` and `path`, non-negative integer
  `statusCode`, `startTimeMs` and `durationNs`, and a valid `parentSpanId` or `aborted` when
  present); anything else is skipped and counted in `ignored` as malformed. A stored span keeps
  only those fields, with strings cut to 1,024 characters, so large span-shaped lines no longer
  fill the span ring and every dashboard client with up to 1 GiB.
- An alert rule with `forWindows: N` now fires only on N adjacent breaching windows: a gap between
  windows (dropped agent lines, an agent restart, a clock step back) restarts the count. A rule's
  state is kept by its collector, so a rule firing when one `consume()` run ends no longer fires
  again in the next, and resolves there when it stops breaching.
- A partial line that reaches the collector's NDJSON decoder in tiny pieces (progress dots, a
  spinner) is now held in one buffer that doubles as it fills, capped at `maxLineBytes`, instead
  of one Buffer per piece: 1,000,000 one-byte chunks held 109 MiB of heap before, about 1 MiB now.
- The plugin runner's ESM build now finds its sandbox child script when the package is installed
  under a path containing `)` (a `proj (copy)` or `Dropbox (Company)` folder). It used to look
  for the child at a path relative to the filesystem root, so every rule failed with
  `PHARGUS_SANDBOX_CRASHED`. The plugin runner and the analyzer now find their own directory the
  same way.
- The plugin runner's sandbox child no longer starts a second agent or writes sample lines to the
  host's stdout when the host preloads the agent through `NODE_OPTIONS`: it is forked with its
  stdout ignored and a minimal environment (`PATH`, `SystemRoot` on Windows, and
  `PHARGUS_ENABLED=false`), so it no longer receives `NODE_OPTIONS` or any of the host's secrets.

- The dashboard login link (`/login#token=<token>`) now keeps `+`, `/` and `=` in a token
  instead of turning `+` into a space, so base64 tokens work; other characters can be
  percent-encoded.

### Security

- A heap snapshot file under the 256 MiB cap can no longer abort the host process:
  `summarizeHeapSnapshot` and `diffHeapSnapshots` reject JSON nested more than 64 levels deep
  ("nesting too deep"), and the worker no longer keeps every distinct top-level key, only
  `snapshot`, `nodes` and `strings`. Both now fail with a `WorkerTaskError` instead.

- The dashboard returns `400` for malformed request targets and catches request-handler errors, so one request cannot crash the process hosting it.

- Dashboard binds outside loopback now require a token of at least 16 characters; short tokens are refused before the server binds.

- A dashboard without a token now refuses to start when `allowedHosts` (`phargus serve --allowed-host`)
  names a host that is not loopback, even on a loopback bind; `phargus serve` exits with code 2
  before binding. Previously a loopback bind plus a public `allowedHosts` name served that name
  with no token. Such a name now needs a token of at least 16 characters, as a non-loopback bind
  does. The `421` body now says such a name needs a token.

- **Breaking change:** The dashboard session cookie is now named `phargus_session_<port>` after
  the port the dashboard is bound to (the actual port on a port 0 bind), instead of
  `phargus_token`, so two dashboards on one host no longer overwrite each other's session. The
  rename signs every browser out once; open the `/login#token=<token>` link again.

- The dashboard refuses `/events` with `503` while 64 clients are connected; closing one frees a
  slot.

- Removed the dead `Secure` cookie branch: the dashboard serves plain HTTP only, so its session
  cookie is never `Secure` (now stated in `docs/LIMITS.md`).

- The webhook sink and the OTLP exporters refuse a URL with a username or password when they are
  created (send credentials with the `headers` option), the OTLP exporters check `headers` as the
  webhook sink does, and a failed delivery no longer copies `fetch`'s message, which could quote
  the full URL or a header value: it reports a fixed text or the network error code (for example
  `fetch failed (ECONNREFUSED)`).

- A hostile source map no longer aborts the process or crashes the symbolization worker.
  `symbolizeStackFrames` now reports a map as malformed (`MalformedSourceMapError` on its frames)
  when its `sources` is not an array or its `mappings` is not a string, in the map or any section
  (a 70-byte map with `"sources":{"length":4294967295}` made V8 end the host with exit code 134),
  or when its mappings are longer than 1/32 of the free worker heap (a mapping-dense map of about
  24 MiB or more killed the worker and rejected the whole call). A built file of up to 64 MiB of
  newlines no longer kills the worker while its `sourceMappingURL` comment is looked for.

## [0.2.1] - 2026-11-08

### Fixed

- The backpressure probe no longer double-counts a stall on `http.ServerResponse` and
  `http.ClientRequest`. On newer Node releases the message flushes to its underlying socket after
  `write()` returns, outside the synchronous window the probe's wrapper suppresses, so the probe
  started a second, separate stall for that socket even though it was the same write already
  tracked as a stall on the message. `createBackpressureProbe` now recognizes a socket covered by
  an open stall on its `_httpMessage` and skips observing it, so one slow write is reported once.

## [0.2.0] - 2026-10-18

### Security

- Behavior change: `symbolizeStackFrames` now confines reads to the working directory when `roots`
  is left out. Frames whose built file or source map lies outside the working directory are no
  longer read; they come back unchanged unless you pass `roots` naming the directories to read
  from, or `roots: null` for the old unconfined behavior.
- Dashboard login no longer puts the token in a request line. Open `/login#token=<token>`: the
  token is in the URL fragment, which the browser never sends; the public login page removes it
  from the address bar and history, then posts it as JSON to the new `POST /session` (4096-byte
  cap, JSON only, constant-time compare), which answers `204` with the same `HttpOnly`,
  `SameSite=Strict` session cookie, or `401` with none. `phargus serve` and the dashboard script
  now point at this link. `/?token=<token>` still works but is deprecated and will be removed in a
  later release; the first use emits a `PHARGUS_DEP_TOKEN_QUERY` deprecation warning.

### Added

- `PHARGUS_CONFIG` pins the agent's config file. When set, the agent loads exactly that `.json`
  or `.js` file (a relative path resolves against the working directory) and does not look for
  `phargus.config.json` or `phargus.config.js` there. An empty value, a missing or unreadable
  file, something that is not a regular file, or any other extension rejects with a
  `PhargusConfigError` naming `PHARGUS_CONFIG`, and never falls back to the working-directory
  lookup. `docs/THREAT-MODEL.md` gains row I1 for the config file as code-execution surface.
- `phargus serve`, a command-line way to get the dashboard without writing a collector. The
  package now has a `bin`, so `node --import @pharn-dev/phargus/agent app.mjs | npx phargus serve`
  reads the agent's NDJSON from stdin (or `-`), replays a capture file given as an argument,
  aggregates it into windows and serves the dashboard. Flags: `--port` (default 7070), `--host`
  (default `127.0.0.1`), `--token`, `--window-ms` (default 1000) and `--max-line-bytes`, plus
  `--help` and `--version`. `PHARGUS_TOKEN` supplies the token, and a non-loopback `--host`
  without one is refused with exit code 2 before anything binds. Diagnostics go to stderr only:
  the dashboard URL, an input-ended line and a `counts:` line (`decoder.invalid`,
  `decoder.oversized`, `collector.ignored`, `dashboard.droppedEvents`). The server keeps running
  after the input ends. SIGINT and SIGTERM close the server and the collector and exit 0; a stuck
  shutdown is forced out with exit code 1 after 5 seconds. Exit codes: 0 success, 1 runtime error
  (unreadable file, port in use), 2 usage error. Errors print without a stack unless
  `PHARGUS_DEBUG` is set. The CLI is ESM-only and is not an `exports` subpath.
  `@pharn-dev/phargus/dashboard` now also exports `isLoopbackHost`. `npm run check:exports`,
  `check:package` and `check:install` verify the `bin`.
- `phargus serve --allowed-host <host>`, repeatable, passed to the dashboard's `allowedHosts`.
  It lets a browser reach a server bound with `--host 0.0.0.0` (for example in a container) by
  IP or hostname instead of getting `421`. A bare name matches on any port; `host:port` matches
  exactly. An empty value, or one with whitespace or `/`, is a usage error (exit code 2). It does
  not lift the token requirement for a non-loopback `--host`.
- Webhook alert sinks take an optional `headers` option, for example
  `{ authorization: 'Bearer …' }`, sent with every request (review finding F23). It works on
  `createWebhookSink` and on a `{ type: 'webhook' }` sink config. Headers are copied and checked
  when the sink is created: a name must be an HTTP token, a value must be a string with no control
  characters (tab aside) and nothing above U+00FF, and the same name twice in different case is
  rejected. `content-type` is reserved for the sink's own `application/json`, so supplying it is a
  `TypeError` rather than a silent override. `__proto__` is rejected too, because Node's `fetch`
  drops it. Errors name the header, never its value.
- OTLP metrics export (`@pharn-dev/phargus/otel`) now carries every window field (review finding
  F22). New gauges `phargus.gc.pause.max` and `phargus.backpressure.stall.max` (`ns`); new delta
  monotonic sums `phargus.gc.pause.total` and `phargus.backpressure.stall.total` (`ns`),
  `phargus.backpressure.events` (`{event}`), `phargus.window.samples` and
  `phargus.window.late_samples` (`{sample}`, from the window's `count` and `late`). The metrics
  resource now carries `service.instance.id`, `host.name` and `process.pid` beside
  `service.name`, so several instances no longer merge into one series. `service.instance.id`
  defaults to a random UUID generated once per process; the new `serviceInstanceId` option on
  `createOtlpMetricsExporter` and `toOtlpMetrics` overrides it, and an empty or non-string value
  throws a `TypeError`. The trace exporter is unchanged.

- `docs/API.md`, a reference of every supported export per subpath. `npm run check:exports` now
  also compares each subpath's runtime export names with an exact expected list, through `import`
  and `require`, and fails on a name added or missing.

### Fixed

- Lower memory cost of HTTP tracing under load. The tracer's span buffer kept each of its 1024
  most recent spans as an object plus four strings, and under load each lived long enough to be
  promoted by V8 and die in the old generation (about 3× the agent-off promotion rate on a
  promise-heavy server, and about 25 MiB more RSS after a minute). Spans are now stored as bytes
  in preallocated slots, which take about 280 KiB for the default 1024 spans. Promotion and
  steady-state RSS now match the agent-off run. What is buffered, dropped and exported is
  unchanged.
- Lower per-request CPU cost of HTTP tracing. Trace and span ids are now cut from a 4 KiB buffer
  of CSPRNG bytes refilled as it runs out, instead of one `randomBytes()` call (and Buffer) per
  id; a CPU profile of the overhead benchmark put those calls at about 16% of the busy time of a
  traced server. Ids keep their format (lowercase hex, never all zeros) and no byte is used twice.
- The dashboard no longer reports a normal SSE client disconnect as a server error. A write to a
  connection the client had already closed (`EPIPE`) is now treated like `ECONNRESET`: the client
  is cleaned up and `onError` (or the process warning) is not called. Other errors on an SSE
  response or socket are still reported, and cleanup stays idempotent.
- `summarizeHeapSnapshot` and `diffHeapSnapshots` (`@pharn-dev/phargus/analyzer`) no longer time
  out on large snapshots within a raised `maxSnapshotBytes` (review finding F27). The task timeout
  is now `max(30 s, size / 20 MB/s)`, summed over both files for a diff, computed by the new
  `heapSnapshotTimeoutMs(bytes)` export. It applies when no `timeoutMs` is passed and the pool is
  the one the call makes or one from `createHeapSnapshotPool()` without `taskTimeoutMs`. An
  explicit `timeoutMs` always wins, and a pool made with `taskTimeoutMs`, `createWorkerPool` or
  anything else keeps its own timeout. At the default 256 MiB cap the timeout stays 30 s.
- Collector persistence no longer backpressures `consume()` (review finding F25). A slow disk used
  to hold every window up behind the append, all the way back to the source. Windows now go
  through a bounded queue and are appended one at a time, in emission order, off the pipeline.
  `persist.maxQueueSize` sets how many wait (default 1024); it must be a positive safe integer,
  or `createCollector` throws a `RangeError`. When the queue is full the oldest window is dropped.
  `collector.persistence.dropped` counts those drops and `collector.persistence.failed` counts
  windows whose append failed (both integers). A failed append still rejects `consume()` with the
  append error, now without waiting for the source to end. `close()` and the end of `consume()`
  wait for the queue to drain, with no time limit, so a disk that never completes an append
  stalls `close()`. `close()` stops accepting windows before it drains, so a `consume()` still
  running cannot hold it open; a window that arrives after it is counted in `failed`.
- OTLP exporters (`@pharn-dev/phargus/otel`) no longer lose spans and windows under load (review
  finding F2). They used to send one request per exported span or window, with one request in
  flight, and silently dropped the newest batch once 64 were queued. They now batch: pending
  items go out in one request when `maxBatchSize` (default 512) items are pending or after
  `flushIntervalMs` (default 1000 ms), one request at a time. At most `maxQueueSize` (default 2048) items are held; when full, the OLDEST pending items are dropped, counted and reported
  through `onError` as aggregated "dropped" reports. New counters `droppedItems`, `exportedItems`
  and `failedItems` sit beside `droppedBatches` and `failedBatches`. The flush timer is
  `unref()`ed and armed only while items are pending. A record that cannot be encoded fails only
  itself. Behaviour change: one export call is no longer one request, and the first send waits up
  to `flushIntervalMs` unless a full batch is pending; call `close()` or `flush()` before exit.
  `queueCapacity` is deprecated: still accepted and validated, but it no longer bounds anything
  (the queue holds items, not batches); use `maxQueueSize`.
- Dashboard: a client that connects to `/events` now receives the collector's whole history
  (every buffered alert, window and span) instead of losing part of it to the live-event drop
  queue; with full buffers it previously got no alerts and a truncated window history. The replay
  is written in one call outside that queue, alerts first, then windows, then spans.
  `maxBufferedEvents` and `droppedEvents` now cover live events only.
- Dashboard: a request whose `Host` is not allowed still gets `421`, but now with a short
  `text/plain` body naming the `allowedHosts` option and `phargus serve --allowed-host` (review
  finding F24). It used to be bodyless, so behind a proxy or a container port map the browser
  showed a blank page. The rejected `Host` is not echoed back.
- The collector no longer dies on non-agent stdout lines. `collector.consume()` now accepts any
  parsed records: foreign records (not agent data) and malformed ones (agent-shaped but unusable)
  are skipped and counted in `collector.ignored`, with an optional `onIgnored` hook, instead of
  rejecting `consume()`. Malformed agent records are skipped rather than thrown. The new
  `createNdjsonDecoder` export turns the byte stream into objects with bounded line memory and
  counts non-object (`invalid`) and over-long (`oversized`) lines.
- Event loop figures no longer include the 10 ms timer interval (review finding F16). The
  sampler's histogram records the whole interval on every tick, so an idle process reported a min
  of about 10 ms and a p50 of about 11 ms, the dashboard showed that as lag, and any alert
  threshold below about 12 ms always fired. `createEventLoopSampler` now passes an explicit
  `resolution` to `monitorEventLoopDelay` and subtracts it from min, max, mean, p50 and p99,
  clamped at 0 in integer nanoseconds, so the values are delay beyond the timer interval and an
  idle loop reads close to 0. It takes an optional `{ resolution }` (whole milliseconds, default
  10; anything else throws a `RangeError`), and the agent exports the `EventLoopSamplerOptions`
  type. Behaviour change: every event loop value, and every window and OTLP metric built from it,
  is about 10 ms lower. The bundled `phargus/event-loop-lag` rule (100 ms default) and the
  example app's 50 ms alert are unchanged; a threshold you set close to 10 ms now fires only on
  real delay.

### Changed

- The agent no longer warns about `PHARGUS_TOKEN` and `PHARGUS_DEBUG`. They belong to
  `phargus serve`, and the agent now ignores them silently, so a shell or container that runs
  both sides of the pipe can set them once. Other unknown `PHARGUS_*` variables still warn.
- Releases now publish on merge: a PR that bumps the version (with its lockfile and a
  `## [X.Y.Z]` section here) is the release. Every push to `main` runs the jobs gate, build,
  publish and release, which release only when `package.json`'s version has no tag yet; the GitHub
  Release notes are that version's section of this file. `NPM_PUBLISH_ENABLED` still has to be
  `true` for the publish and release jobs to run. Checks for the release notes, the version files
  and the workflow run under `npm test`.
- CI: the non-required `node-latest` workflow now also runs `Platform smoke` jobs on
  `windows-latest` and `macos-latest` (review finding F21). On the `.nvmrc` Node floor they run
  `npm ci`, build, `check:exports` and `npm test`, so platform-specific code paths (plugin child
  script paths, the symbolizer worker, process groups) get some CI coverage. The required checks
  still run on Linux only. `.gitattributes` now checks text files out with LF on every platform.
  On Windows, the tests for signal-driven graceful shutdown, a non-writable heap snapshot
  directory, the packed bin's execute bit and the release-workflow check are skipped;
  `docs/LIMITS.md` records these limits. The idle event loop tests now bound p50 by the sampler's
  resolution instead of 5 ms, because Windows timers leave an idle loop at about 5 ms.

### Removed

- The public entry points of `@pharn-dev/phargus/agent`, `/collector`, `/dashboard` and
  `/plugin-runner` no longer export internals and scaffold placeholders (review findings F18,
  F19). This is **breaking** for 0.x consumers that imported them. What is left is the list in
  [`docs/API.md`](./docs/API.md). Removed:
  - `agent`: `encodeNdjsonLine`, `createSpanExport`, `SpanExport`, `enable`, `disable`,
    `drainSpans`, `DEFAULT_SPAN_BUFFER_SIZE`, `HttpTracingOptions`, `SpanDrain`, `toSpanRecord`,
    `isSpanRecord`, `PhargusAgentPlaceholder`
  - `collector`: `createWindowAggregator`, `WindowAggregatorOptions`, `createSpanRouter`,
    `parseWindowLine`, `serializeWindow`, `CollectorPlaceholder`
  - `dashboard`: `DashboardPlaceholder`
  - `plugin-runner`: `PluginRunnerPlaceholder`

## [0.1.0] - 2026-10-12

First release of Phargus (`@pharn-dev/phargus`).

### Added

- Release preparation workflow that validates a tarball without publishing, with explicit opt-in
  for later GitHub Release publishing.
- Installed-package checks for ESM/CJS imports and types, analyzer workers, plugin sandbox, and
  the agent → collector → dashboard SSE flow.

- Single npm package with subpath exports, built as both ESM and CommonJS.
- Open-source baseline: `README.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `docs/THREAT-MODEL.md`,
  `docs/LIMITS.md`, issue and pull request templates.
- CI: format, lint, typecheck, test, build, action-pin checks, CodeQL and gitleaks.
- Manual release process with npm Trusted Publishing and provenance.
- Agent: event loop delay and memory samplers driven by a sampler controller.
- Agent: NDJSON export stream with bounded, drop-oldest backpressure, to stdout or a file.
- Agent: configuration from `PHARGUS_*` environment variables and `phargus.config.{js,json}`.
- Agent: GC sampler (count and pause times by kind) from `PerformanceObserver`.
- Agent: stream backpressure probe that reports stalled writes by call site.
- Agent: `require('@pharn-dev/phargus/agent')` / `import '@pharn-dev/phargus/agent'` (or `--require`/`--import`) starts the
  agent once per process.
- Agent: automatic trace id per incoming `node:http`/`node:https` request through
  `AsyncLocalStorage`, honouring an incoming W3C `traceparent`; `currentTraceId()`.
- Agent: V8 heap space statistics in every sample and on-demand heap snapshots
  (`takeHeapSnapshot`).
- Agent: on-demand allocation sampling through the inspector (`sampleAllocations`).
- Agent: a parser for `node --trace-deopt` output (`createDeoptParser`). It does not capture the
  output itself.
- Agent: runs under the Node permission model; a denied grant disables only that feature with a
  typed `PhargusPermissionError`; `isPermissionModelEnabled()` and `checkPermission()`.
- Agent: HTTP spans exported as NDJSON lines next to samples.
- Collector (`@pharn-dev/phargus/collector`): fixed time windows with integer math and ring buffers of recent
  windows, alerts and spans.
- Collector: window-based alerts with per-metric thresholds.
- Collector: alert sinks for stdout, a file and a webhook (Node core `fetch`).
- Collector: opt-in persistence of recent windows to an append-only file, restored on start.
- Dashboard (`@pharn-dev/phargus/dashboard`): SSE server with token gating for non-loopback binds.
- Dashboard: vanilla-JS live page with event loop, memory, GC, alerts and a trace waterfall of
  recent requests.
- Analyzer (`@pharn-dev/phargus/analyzer`): Worker Thread pool with heap-snapshot summaries and diffs.
- Analyzer: source-map stack-trace symbolization on the worker pool.
- Plugin runner (`@pharn-dev/phargus/plugin-runner`): user rules in an `isolated-vm` sandbox in a child process,
  with a memory limit and a timeout.
- Plugin runner: built-in rules (event loop lag, GC pause share, heap growth) and
  `loadRulesDirectory`.
- OpenTelemetry (`@pharn-dev/phargus/otel`): opt-in OTLP/HTTP JSON export of windows as metrics and spans as
  traces.
- Examples: `examples/express-app` (agent in the app, collector and dashboard in a second process)
  and `examples/worker-pool`.
- Agent: every sample line carries cumulative `dropped: { samples, spans }` loss counters.
- Agent: `createDeoptParser({ maxEvents, maxLineLength })` and `droppedEvents()`.
- Agent: `createSamplerController(onSample, { onError })`; new `PhargusSamplerWarning` and
  `PhargusBackpressureWarning` process warnings.
- Dashboard: `allowedHosts` option for names the dashboard is reached by (reverse proxy, container
  port mapping).
- Collector and OpenTelemetry: `closeTimeoutMs` option on the webhook sink and the OTLP exporters;
  `WindowStore.close()`.
- Analyzer: `maxSnapshotBytes` option (default 256 MiB) and `HeapSnapshotTooLargeError`
  (`ERR_HEAP_SNAPSHOT_TOO_LARGE`); `DEFAULT_RESOURCE_LIMITS`, `DEFAULT_MAX_SNAPSHOT_BYTES`.
- Analyzer: symbolizer `roots` option (reads confined by `realpath`) and `maxFileBytes` (default
  64 MiB); `DEFAULT_MAX_SOURCE_FILE_BYTES`.
- Plugin runner: `maxFindings` (default 10 000) and `maxResultBytes` (default 1 MiB) options.
- `bench/overhead.mjs` (agent-on versus agent-off benchmark), `bench/soak.mjs` (leak checks under
  load) and a nightly workflow that runs both.
- CI: `npm run check:package` in the Build job checks the tarball contents and that
  `engines.node` matches `.nvmrc`.

### Changed

- Renamed the project and npm package to Phargus (`@pharn-dev/phargus`). Imports and preloads now
  use `@pharn-dev/phargus/<subpath>`; configuration uses `PHARGUS_*` environment variables and
  `phargus.config.{js,json}`. Existing integrations must update those names.
- Renamed public errors and warnings to `Phargus*`, error codes to `PHARGUS_*`, built-in rule IDs
  and OpenTelemetry metric names to `phargus/...` and `phargus.*`, and the dashboard session
  cookie to `phargus_token` (existing dashboard sessions must sign in again).
- `engines.node` is now `>=22.18.0`, and `.nvmrc` pins `22.18.0`; required CI jobs run on that
  floor.
- The package no longer ships declaration maps or the analyzer test fixture; `.js.map` files embed
  their sources.
- Agent: an unknown `PHARGUS_*` variable prints one warning on stderr and is ignored, instead of
  disabling the agent.
- Agent: samples and spans are queued in separate lanes, each bounded by `queueBound`; sample lines
  are written first.
- Agent: the backpressure probe also covers `Duplex`, `Transform`, `PassThrough`, `net.Socket`,
  `tls.TLSSocket`, `http.ServerResponse` and `http.ClientRequest`.
- Agent: an ESM and a CJS copy of the agent share one set of prototype wrappers.
- Agent: `traceparent` with an all-zero parent id starts a new trace; versions other than `00` are
  parsed with the `00` layout.
- Dashboard: requests whose `Host` is not allowed get `421`; a cross-origin `Origin` on `/events`
  or a non-GET request gets `403`.
- Dashboard: `?token=` is accepted only on `GET /` and exchanged for an `HttpOnly`,
  `SameSite=Strict` cookie; assets and `/events` take the cookie or `Authorization: Bearer`.
- Dashboard: malformed-request warnings are rate-limited to one report plus one summary per 10 s;
  client resets are not reported.
- Collector and OpenTelemetry: `close()` waits at most `closeTimeoutMs`, then drops queued batches
  and aborts in-flight requests, counting both.
- Collector: `collector.close()` closes the sinks first and latches the window store.
- Analyzer: every pool worker runs with `resourceLimits` (default 512 MiB old, 64 MiB young
  generation).
- Analyzer: the heap-snapshot worker streams the file; snapshots must list `snapshot`, `nodes` and
  `strings` in V8's order and have at most 262 144 distinct object names.
- Analyzer: workers no longer inherit entry-point flags such as `--input-type`, `-e` or
  `--inspect`.
- Plugin runner: the sandbox child receives the host's `--permission`, `--experimental-permission`
  and `--allow-*` flags.

### Fixed

- Agent: requests that arrive while the agent configuration loads are traced.
- Agent: spans no longer evict metric samples from the output queue under load.
- Agent: disabling the backpressure probe or tracing never leaves a throwing `write` or `emit`
  behind and never removes a wrapper another library installed later.
- Agent: the stream `write` wrappers keep the original arity (`write.length === 3`).
- Agent: a throwing `onSample` callback no longer becomes an uncaught exception.
- Agent: the deopt parser no longer keeps every event forever.
- Analyzer: an oversized heap snapshot can no longer abort the host process with a fatal
  out-of-memory error.
- Analyzer: a host started with `--input-type=module -e` can start analyzer workers.
- Collector: `append()` after `collector.close()` no longer reopens the persistence file.
- Dashboard: a stalled SSE client no longer retains dropped events.

### Security

- Dashboard: `Host`/`Origin` allowlist against DNS rebinding.
- Dashboard: the token no longer appears in page, asset or SSE URLs; the session cookie holds an
  HMAC of the token, not the token. `/events` and error responses send `nosniff`, a
  `default-src 'none'` CSP and `Referrer-Policy: no-referrer`.
- Collector and OpenTelemetry: webhook and OTLP requests never follow redirects (a 3xx is a failed
  delivery) and read at most 64 KiB of a response body.
- Files the agent, the window store and the file alert sink create are mode `0600`.
- Analyzer: symbolizer parse errors no longer quote file content.
- Plugin runner: rule results are capped in the child and validated on the host; rule error
  messages are cut to 4 096 characters.
