<p align="center">
  <img src="./docs/assets/pharn-node-diagnostics-logo.svg" alt="Pharn Node Diagnostics" width="96">
</p>

<h1 align="center">Pharn Node Diagnostics</h1>

<p align="center"><strong>All-seeing runtime diagnostics for Node.js.</strong></p>

<p align="center">
  One line in your process. Event loop lag, memory, GC, stream backpressure and request traces.<br>
  Zero dependencies in the agent, no hosted account, no separate backend.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/pharn-node-diagnostics"><img alt="npm" src="https://img.shields.io/npm/v/pharn-node-diagnostics?label=npm"></a>
  <a href="https://github.com/pharn-dev/pharn-node-diagnostics/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/pharn-dev/pharn-node-diagnostics/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/pharn-dev/pharn-node-diagnostics/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/pharn-dev/pharn-node-diagnostics/actions/workflows/codeql.yml/badge.svg"></a>
  <a href="https://github.com/pharn-dev/pharn-node-diagnostics/actions/workflows/gitleaks.yml"><img alt="Secrets" src="https://github.com/pharn-dev/pharn-node-diagnostics/actions/workflows/gitleaks.yml/badge.svg"></a>
  <a href="./LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache--2.0-green"></a>
  <a href="./package.json"><img alt="Node" src="https://img.shields.io/badge/node-%3E%3D22.18-339933"></a>
</p>

```bash
npm install pharn-node-diagnostics
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve
```

<p align="center">
  <img src="./docs/assets/dashboard.gif" alt="The Pharn Node Diagnostics dashboard: event loop lag, memory and GC cards, alerts firing and resolving, and a waterfall of recent requests" width="640">
</p>

> **Status:** the npm package is `pharn-node-diagnostics` from version 0.9.0 on; earlier versions had
> another name (see [`CHANGELOG.md`](./CHANGELOG.md)). `main` can be ahead of the latest release: those
> changes are listed there under `Unreleased`. Roadmap steps S0 to S7 are implemented (agent, collector,
> dashboard, tracing, V8 and memory depth, plugin runner, OpenTelemetry export; see
> [`ROADMAP.md`](./ROADMAP.md)).

## Contents

- [Why Pharn Node Diagnostics](#why-pharn-node-diagnostics)
- [Quick start](#quick-start)
- [Agent skills](#agent-skills)
- [Configuration](#configuration)
- [What you get](#what-you-get)
- [How it fits together](#how-it-fits-together)
- [Safety and limits](#safety-and-limits)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

---

## Why Pharn Node Diagnostics

Pharn Node Diagnostics is for a quick look at a live process: one line, in-process, no account.

|                            | One-line setup | Runs in the live process | Needs an account  | Analysis              |
| -------------------------- | -------------- | ------------------------ | ----------------- | --------------------- |
| [clinic.js][clinic]        | no             | one-shot capture         | no                | offline, after        |
| OpenTelemetry              | no             | yes                      | no, but a backend | in your backend       |
| Hosted APMs                | yes            | yes                      | **yes**, and paid | in the vendor's UI    |
| **Pharn Node Diagnostics** | **yes**        | **yes**                  | **no**            | live, in your browser |

The agent's zero-dependency rule is never relaxed: `src/agent` imports Node core only, and an ESLint
rule enforces it.

[clinic]: https://clinicjs.org/

---

## Quick start

**Requires Node.js 22.18 or newer** (`engines.node` is `>=22.18.0`; [`.nvmrc`](./.nvmrc) pins the
tested floor). On Node 22, request tracing is noticeably more expensive for promise-heavy code than
on Node 24; see [`docs/LIMITS.md`](./docs/LIMITS.md#1-cost-and-overhead).

Two commands: install the package, then run your app with the agent and pipe its output into
`pharn-node-diagnostics serve`.

```bash
npm install pharn-node-diagnostics
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve
```

`pharn-node-diagnostics serve` prints `pharn-node-diagnostics: dashboard at http://127.0.0.1:7070` on stderr; open that address.
Your app's stdout is the pipe, so it may log there too: lines that are not agent data are copied
to `pharn-node-diagnostics serve`'s stdout, so your app's own output still reaches the terminal
(`--no-passthrough` turns that off). When the app exits, the dashboard keeps serving what it collected until you press
Ctrl-C.

With `node:cluster` or forked children, every process inherits the agent and the pipe. The dashboard
lists the errors of all of them, but its runtime figures and requests follow one process only. The
warning that other processes were skipped comes only when the input ends or you stop `pharn-node-diagnostics serve`.
Until then, if the followed process serves no HTTP, as a cluster primary does, the sign is a request
list that stays empty while your app serves requests. See
[`docs/LIMITS.md`](./docs/LIMITS.md#2-in-process-so-shared-fate).

### Other ways to load the agent

For a CommonJS app, use `--require` instead of `--import`:

```bash
node --require pharn-node-diagnostics/agent app.js | npx pharn-node-diagnostics serve
```

Or load the agent in code, first, before your own code:

```js
// CommonJS
require('pharn-node-diagnostics/agent');

// ESM
import 'pharn-node-diagnostics/agent';
```

By default the agent writes one sample line per second (about 450 bytes) to **your process's
stdout**, plus one line per traced request. That is all the agent does on its own: it starts no server.
`pharn-node-diagnostics serve` (below), or a collector you wire yourself, turns that stream into the dashboard.

### The live dashboard

#### `pharn-node-diagnostics serve`

```text
pharn-node-diagnostics serve [options] [file|-]
```

| Option                  | Default     | Meaning                                                                                                                                                    |
| ----------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--port <n>`            | `7070`      | Port to listen on, `0` to `65535`. `0` picks a free port.                                                                                                  |
| `--host <address>`      | `127.0.0.1` | Address to bind. A non-loopback host needs a token.                                                                                                        |
| `--token <value>`       | none        | Require a token. Non-loopback hosts need at least 16 characters. Prefer `PHARN_NODE_DIAGNOSTICS_TOKEN`: a flag shows in the process list.                  |
| `--allowed-host <host>` | none        | Also answer this `Host` name. Repeatable; `host:port` matches exactly.                                                                                     |
| `--window-ms <n>`       | `1000`      | Aggregation window in milliseconds.                                                                                                                        |
| `--max-line-bytes <n>`  | `1048576`   | Longest accepted input line in bytes.                                                                                                                      |
| `--no-passthrough`      |             | Do not copy the app's own lines to stdout.                                                                                                                 |
| `--alert <rule>`        | none        | Raise an alert: `<metric><op><threshold>[:<windows>]`, for example `eventLoop.p99>50ms:3`. Repeatable.                                                     |
| `--rules <file>`        | none        | Run your own rules on the closed windows and raise their findings as alerts. Needs `isolated-vm`. Repeatable.                                              |
| `--repo-root <dir>`     | none        | Map error frames through source maps and name them relative to `<dir>`. Or set `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`.                                         |
| `--repo-subdir <dir>`   | none        | The app's folder in the repository (`apps/web`), put before every in-app frame path. Or set `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR`.                          |
| `--persist <file>`      | none        | Keep recent windows in `<file>` and restore them on start, so a restart keeps the previous commit. Or set `PHARN_NODE_DIAGNOSTICS_PERSIST`.                |
| `--otlp-endpoint <url>` | none        | Send windows and spans to an OpenTelemetry backend at this base address. Or set `OTEL_EXPORTER_OTLP_ENDPOINT`.                                             |
| `--otlp-observatory`    | off         | Send them to pharn.dev, metadata only, with `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`; not with `--otlp-endpoint`. Or set `PHARN_NODE_DIAGNOSTICS_OBSERVATORY=1`. |
| `-h`, `--help`          |             | Print the usage text.                                                                                                                                      |
| `-v`, `--version`       |             | Print the version.                                                                                                                                         |

- **Input.** stdin by default (or `-`). Give a file path to replay a capture: redirect the app's
  stdout to a file, then run `npx pharn-node-diagnostics serve capture.ndjson`. The server keeps running after
  the input ends, serving what it collected, until you stop it.
- **Token.** On loopback no token is needed. For any other `--host` set one with at least 16
  characters; generate a random token with `openssl rand -hex 16`. For example,
  `PHARN_NODE_DIAGNOSTICS_TOKEN=$(openssl rand -hex 16) npx pharn-node-diagnostics serve --host 0.0.0.0`; without a token or
  with a shorter one, the command exits with code 2 before binding. `PHARN_NODE_DIAGNOSTICS_TOKEN`,
  `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`, `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR`, `PHARN_NODE_DIAGNOSTICS_PERSIST`, `PHARN_NODE_DIAGNOSTICS_OBSERVATORY`,
  `PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL` and `PHARN_NODE_DIAGNOSTICS_DEBUG` belong to `pharn-node-diagnostics serve`; the agent ignores them, so they can sit in an
  environment shared with the app. See **Dashboard access**
  under [Using the library APIs](#using-the-library-apis) for how browsers and scripts present the
  token.
- **Reaching it from another machine.** The server answers only the `Host` names listed under
  **Dashboard access**; any other gets `421`. When the browser uses a different IP or hostname,
  for example with `--host 0.0.0.0` in a container, name it with `--allowed-host` and repeat the
  flag for several names:

  ```bash
  PHARN_NODE_DIAGNOSTICS_TOKEN=... npx pharn-node-diagnostics serve --host 0.0.0.0 \
    --allowed-host dash.internal --allowed-host 192.0.2.10
  ```

  A bare name matches on any port, so it also works behind a port mapping; `host:port` matches
  only that port. The value is a host, not a URL: an empty value, whitespace or `/` is a usage
  error (exit `2`). `--allowed-host` does not replace the token: a name that is not loopback needs
  one of at least 16 characters even with the default loopback `--host`, or the command exits with
  code 2 before binding.
  The dashboard is plain HTTP, so across an untrusted network still use an SSH tunnel or a
  TLS-terminating proxy.

- **The app's own output passes through to stdout.** When the input is stdin, every line that is
  not agent data (plain text and JSON log lines) is written to `pharn-node-diagnostics serve`'s stdout, in input
  order, with a newline. Agent lines, lines longer than `--max-line-bytes` and malformed agent
  records are not echoed. Passthrough is off for a file input; `--no-passthrough` turns it off for
  stdin. When more than 1 MiB is waiting to be written (a slow or stuck reader), further lines are
  dropped and counted (not on Windows, where a stuck reader blocks the process; see
  [`docs/LIMITS.md`](./docs/LIMITS.md)); if stdout closes (`EPIPE`), passthrough stops with one
  stderr line and the server keeps running.
- **Deoptimized functions.** Run the app with
  `node --trace-deopt --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve` and the
  dashboard lists the functions that bailed out of optimized code, with a count and the latest
  reason. `pharn-node-diagnostics serve` needs no option for it. Put the flag on the command line; `NODE_OPTIONS`
  refuses it. The agent must write to stdout, where V8 prints. The lines still pass through to the
  terminal and still count in `decoder.invalid`. Use it to investigate, not all the time: V8's lines
  can break agent lines, which are then lost. See [`docs/LIMITS.md`](./docs/LIMITS.md) section 3.
- **Alerts from the command line.** `--alert '<metric><op><threshold>[:<windows>]'` defines a
  collector alert rule; repeat the flag for several rules. `<metric>` is a window field such as
  `eventLoop.p99`, `eventLoop.max`, `memory.rssLast`, `gc.maxPause` or `backpressure.maxStall`
  (`--alert` with an unknown name lists them all). `<op>` is `>` or `>=`. `<threshold>` is an
  integer in the metric's own unit (nanoseconds, bytes or a count), or with a unit: `ms` or `s`
  for the time metrics, `MiB` or `GiB` for the memory metrics. `:<windows>` makes the rule fire
  only after that many consecutive windows (default 1). Each rule prints one stderr line when it
  fires and one when it resolves, and the dashboard's Alerts panel shows both:

  ```bash
  node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --alert 'eventLoop.p99>50ms:3'
  npx pharn-node-diagnostics serve --alert 'memory.rssLast>=512MiB' capture.ndjson
  ```

  An unknown metric, another operator, a bad number or unit, a unit that does not fit the metric,
  or the same rule twice is a usage error (exit `2`). Quote the value: `>` is a shell redirect.

- **Your own rules.** `--rules <file>` runs rules that look at several windows at once, up to the
  newest 300, each time a window closes. They run in an `isolated-vm` sandbox, an optional peer
  dependency, so install both: `npm install pharn-node-diagnostics isolated-vm`. A `.json` file sets up
  bundled rules (`pharn-node-diagnostics/event-loop-lag`, `pharn-node-diagnostics/heap-growth`, `pharn-node-diagnostics/gc-pause-share`;
  [their parameters](./docs/API.md#bundled-rules)):

  ```json
  { "pharn-node-diagnostics/event-loop-lag": { "thresholdNs": 50000000, "windows": 3 } }
  ```

  A `.js` file is one rule of your own, named after the file: the body of a function that receives
  `windows` and returns `[{ windowStart, message }]`
  ([how to write one](./docs/API.md#writing-a-rule)). Repeat the flag for several files:

  ```bash
  node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --rules lag.json --rules slow.js
  ```

  A rule prints one stderr line when it starts to report new windows and one when it stops, and the
  dashboard's Alerts panel shows both. A rule that throws or runs over 1 second is reported once,
  and is turned off after 3 failures in a row, until a restart; windows keep closing meanwhile. A
  file that cannot be used, or a missing `isolated-vm`, exits with code 2 before anything is served.
  Replaying a capture of more than 300 windows can miss incidents: the input can outrun the rules,
  and windows no run saw are counted in `collector.ruleSkippedWindows`.
  See [`docs/LIMITS.md`](./docs/LIMITS.md) section 3.

- **Error frames name the source file and line.** The agent writes each error frame's built
  position (`dist/server.js:1:48211` for a bundled app). With `--repo-root <dir>` (or
  `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`), `pharn-node-diagnostics serve` maps every frame through the source map next to the built
  file, on a Worker Thread, and names it relative to `<dir>`, the checkout of the commit the app
  runs:

  ```bash
  node --import pharn-node-diagnostics/agent dist/server.js | npx pharn-node-diagnostics serve --repo-root .
  ```

  A mapped frame carries the source `file`, `line` and `column`, `inApp` and a repository-relative
  `path` (`src/server.ts`). A frame that cannot be mapped (no map, a malformed map, a map over
  32 MiB, a map whose source lies outside `<dir>`) keeps its built position and is marked
  `unmapped`. A dependency (`node_modules`), a file outside `<dir>` and Node's own frames are
  `inApp: false` and carry no `path`. Reads stay inside `<dir>`. A `--repo-root` that is not a
  directory exits with code 1 before reading input. The maps must be deployed next to the code and
  the layout must match the commit; see [`docs/LIMITS.md`](./docs/LIMITS.md) section 3.
  When `<dir>` is an app's folder inside a larger repository, name that folder with `--repo-subdir`
  (see "An app in a monorepo" below).

- **Persistence across restarts.** Without `--persist` the windows live in memory, so a
  `pharn-node-diagnostics serve` that restarts with each deploy starts with no previous commit: the "new since
  this commit" alert and the runtime regression report never fire. With `--persist <file>` (or
  `PHARN_NODE_DIAGNOSTICS_PERSIST`), each closed window is appended to `<file>` and the windows are restored from
  it when the input starts, so the previous commit's windows survive the restart. The file holds at
  most 16 MiB (compaction keeps the newest windows), is created with mode `0600`, and must sit in
  an existing directory; a disk failure is counted and warned about, never fatal. The dashboard's
  "Load older windows" button reads windows older than the ones on the page from the same file. For
  example:

  ```bash
  node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --persist /var/lib/pharn-node-diagnostics/windows.ndjson
  ```

- **OpenTelemetry export.** With `--otlp-endpoint <url>` (or `OTEL_EXPORTER_OTLP_ENDPOINT`), each
  window is sent as metrics and each request as a trace span, as OTLP/HTTP JSON. `<url>` is the base
  address; `v1/metrics` and `v1/traces` are added to it. A gRPC endpoint (usually port 4317) does not
  work. `OTEL_EXPORTER_OTLP_HEADERS` adds headers, as `name=value` pairs separated by commas with
  percent-encoded values; `pharn-node-diagnostics serve` never prints them. They go to the endpoint in use, also to one
  given with `--otlp-endpoint`: empty the variable when they are meant for another backend.

  ```bash
  node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --otlp-endpoint http://localhost:4318
  ```

  The backend gets request paths, the host name and the pid, unless a pharn.dev key is set
  (`PHARN_NODE_DIAGNOSTICS_PHARN_KEY` or `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY`) or the endpoint is on pharn.dev
  ([what each profile sends](#what-each-profile-sends)). `--otlp-observatory` (or
  `PHARN_NODE_DIAGNOSTICS_OBSERVATORY=1`) sends to pharn.dev instead, always without those three:

  ```bash
  node --import pharn-node-diagnostics/agent app.mjs | PHARN_NODE_DIAGNOSTICS_PHARN_KEY=<key> npx pharn-node-diagnostics serve --repo-root . --otlp-observatory
  ```

  OTLP goes to one destination. `--otlp-endpoint` next to `--otlp-observatory` or
  `PHARN_NODE_DIAGNOSTICS_OBSERVATORY=1` exits with code 2; `PHARN_NODE_DIAGNOSTICS_OBSERVATORY=0` turns the observatory off for one
  run. Next to `OTEL_EXPORTER_OTLP_ENDPOINT` the observatory wins: that endpoint and
  `OTEL_EXPORTER_OTLP_HEADERS` are ignored, with a warning. The pharn.dev address is provisional until
  pharn.dev's OTLP intake exists; `PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL` replaces it.

  `OTEL_EXPORTER_OTLP_ENDPOINT` is a standard variable, which 0.6.0 and earlier did not read. When it is
  already set for the app, `pharn-node-diagnostics serve` in the same environment exports there too, with
  `OTEL_EXPORTER_OTLP_HEADERS`, and with request paths, the host name and the pid unless a key is set or
  the endpoint is on pharn.dev. A value that is not an `http:` or `https:` URL, such as
  `collector:4317`, or a header list that cannot be parsed stops `pharn-node-diagnostics serve` with exit code 2. If the
  app runs an OpenTelemetry SDK, the agent writes no request spans
  ([details](#next-to-an-opentelemetry-sdk)), so `pharn-node-diagnostics serve` exports no traces, only the `pharn_node_diagnostics.*`
  metrics, on top of the SDK's. With `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1` set for the app, the backend gets each
  request the SDK traces twice: the SDK's server span and Pharn Node Diagnostics', under the same `service.name` when
  `OTEL_SERVICE_NAME` is set for both. The two share a trace id only when the request came with a
  `traceparent` header, or when an error was reported, `currentTraceId()` was called or the app sent an
  HTTP request while it ran.
  To keep the export off, as in 0.6.0, give `pharn-node-diagnostics serve` an empty variable, which counts as unset:

  ```bash
  node --import pharn-node-diagnostics/agent app.mjs | OTEL_EXPORTER_OTLP_ENDPOINT= npx pharn-node-diagnostics serve
  ```

- **Diagnostics go to stderr only.** The dashboard URL, a line when the input ends, and a
  `counts:` line when the input ends and again at exit: `decoder.invalid` (text lines),
  `decoder.oversized`, `decoder.foreign` (JSON objects that are not agent records, such as JSON
  log lines), `collector.ignored` (agent-shaped records it could not use),
  `dashboard.droppedEvents`, `passthrough.dropped` (lines not echoed because 1 MiB was already
  waiting), and `agent.droppedSamples` and `agent.droppedSpans` (the agent's own drop counters,
  from the latest window), with `--repo-root`, `collector.symbolizeFailed` (errors kept with
  the frames the agent wrote because symbolization failed), with `--persist`,
  `collector.persistDropped` and `collector.persistFailed` (windows not written to the file), and with
  `--rules`, `collector.ruleFailed` (failed runs) and `collector.ruleSkippedWindows` (windows no run
  saw, because the rules were too slow, the last one was turned off, or `serve` was stopped first).
  With `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`, `pharn.dropped` counts the errors that reached the pharn.dev link and were not delivered, and
  with `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` on, `pharn.messagesSent` and `pharn.messagesDropped` count the redacted
  messages.
  With OTLP on, `otlp.sent` counts the windows and spans in batches the endpoint accepted whole, and
  `otlp.dropped` the windows and spans not delivered plus the spans or data points the endpoint rejected
  in a batch it accepted in part.
  Errors print without a stack; set `PHARN_NODE_DIAGNOSTICS_DEBUG=1` to get one.
- **Exit codes.** `0` for help, version and a graceful stop on `SIGINT` or `SIGTERM`; `1` for a
  runtime error (unreadable file, port in use, a `--repo-root` that is not a directory, a
  `--persist` that is not a file in an existing directory) or a shutdown that did not finish in 5 seconds;
  `2` for a usage error (unknown flag, bad value, non-loopback host without a token, a `--rules` file
  that cannot be used, a bad pharn.dev or OTLP setting, or the observatory without a key or next to
  `--otlp-endpoint`).

#### Using the library APIs

To embed the collector and dashboard in your own process, wire `pharn-node-diagnostics/collector` and
`pharn-node-diagnostics/dashboard` yourself. A minimal version, which is what `pharn-node-diagnostics serve` does:

```js
// collect.mjs — run as: node --import pharn-node-diagnostics/agent app.mjs | node collect.mjs
import { pipeline } from 'node:stream/promises';
import { createCollector, createNdjsonDecoder } from 'pharn-node-diagnostics/collector';
import { createDashboardServer } from 'pharn-node-diagnostics/dashboard';

const collector = createCollector({ windowMs: 1000, capacity: 300 });
const dashboard = await createDashboardServer({ collector, host: '127.0.0.1', port: 7070 });
process.stderr.write(`pharn-node-diagnostics dashboard on ${dashboard.url}\n`);
const decoder = createNdjsonDecoder({ deopts: true });
await pipeline(process.stdin, decoder, (records) => collector.consume(records));
```

Your app may write to the same stdout. Lines that are not JSON objects (plain text, truncated
lines) and lines longer than `maxLineBytes` (1 MiB by default) are skipped and counted as
`decoder.invalid` and `decoder.oversized`; JSON objects that are not agent records, such as the
lines of a JSON logger, and agent-shaped records that cannot be aggregated are skipped and counted
as `collector.ignored`. Neither is thrown. Pass `onSkipped` to `createNdjsonDecoder` or `onIgnored`
to `createCollector` to see each skipped line or record. With `createNdjsonDecoder({ agentOnly:
true })` the decoder skips JSON objects that are not agent records itself, counts them as
`foreign` and reports them through `onSkipped` with their raw line, in input order with the text
lines; this is how `pharn-node-diagnostics serve` passes the app's output through. With `deopts: true`, as above
and in `pharn-node-diagnostics serve`, the decoder hands V8's `--trace-deopt` bailout lines to the collector,
which counts them in each window's `deopts`.

[`examples/express-app`](./examples/express-app) is the complete version: it forks the app, reads
its stdout into a collector with an alert rule, serves the dashboard, and shuts both down cleanly.
The recording above is that example.

**Dashboard access.**

- On a loopback address (`127.x.x.x`, `localhost`, `::1`) the token is optional, unless
  `allowedHosts` names a host that is not loopback. Binding any other address, or allowing such a
  name, requires a token with at least 16 characters; generate one with `openssl rand -hex 16`.
  A shorter token is refused at startup. Use a hex or base64url token; any other character can be
  percent-encoded in the login link (`+` as `%2B`).
- With a token, open `http://<host>:<port>/login#token=<token>` once in a browser. The token is in
  the URL fragment, which the browser never sends to the server. The login page removes the
  fragment from the address bar and history, then posts the token to `POST /session` in a JSON
  body; the server answers `204` with an `HttpOnly`, `SameSite=Strict` cookie and the page opens
  `/`. A wrong token gets `401` and no cookie.
- Scripts and `curl` send `Authorization: Bearer <token>`, for example to `/events`.
- The server answers only requests whose `Host` is the bound address on the bound port (plus
  `localhost`, `127.0.0.1` and `[::1]` for a loopback or `0.0.0.0`/`::` bind); anything else gets
  `421`. A request to `/events` or `/windows` that a browser marks as cross-origin (`Origin` or
  `Sec-Fetch-Site`) gets `403`. Behind a reverse proxy, or when you reach the dashboard by another
  name, list that name in `allowedHosts` (`--allowed-host` for `pharn-node-diagnostics serve`). A name that is not
  loopback requires a `token` of at least 16 characters, even on a loopback bind.
- The dashboard is plain HTTP. For remote access use an SSH tunnel or a TLS-terminating proxy.

---

## Agent skills

If you work with a coding agent, [`.agents/skills`](./.agents/skills) has five skills that set up Pharn
Node Diagnostics and diagnose an app with it. Ask in plain language; the agent picks the skill.

| Skill                             | What it does                                                                                        |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `pharn-node-diagnostics-setup`    | Connects Pharn Node Diagnostics to your app and verifies the dashboard receives real samples        |
| `pharn-node-diagnostics-diagnose` | Investigates slow requests, event-loop stalls, GC pressure and stream backpressure                  |
| `pharn-node-diagnostics-verify`   | Compares before and after measurements and says whether a fix helped, regressed or is inconclusive  |
| `pharn-node-diagnostics-memory`   | Separates heap, RSS and buffer growth and reads heap snapshot summaries and diffs                   |
| `pharn-node-diagnostics-rules`    | Turns an observed condition into a collector alert or sandboxed rule, replayed before you enable it |

To use them in your project, copy the `pharn-node-diagnostics-*` folders into its skills folder
(`.claude/skills/` for Claude Code). They target version 0.9.x; each one's `references/compatibility.md`
has the details.

---

## Configuration

Choose where the agent writes with `PHARN_NODE_DIAGNOSTICS_OUTPUT`:

| Variable                                   | Default    | Meaning                                                                                                         |
| ------------------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------------- |
| `PHARN_NODE_DIAGNOSTICS_OUTPUT`            | `stdout`   | `stdout`, `none` (agent off), or a file path                                                                    |
| `PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES`  | `67108864` | size bound of a file output (64 MiB): at the bound it is renamed to `<file>.1`; `0` = no bound                  |
| `PHARN_NODE_DIAGNOSTICS_INTERVAL_MS`       | `1000`     | sampling interval                                                                                               |
| `PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND`       | `1024`     | lines held per output queue before the oldest are dropped                                                       |
| `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER`       | `1024`     | spans kept per interval, 0 to 65536; `0` turns request tracing off, samplers stay on                            |
| `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES`    | `false`    | `true` or `1` adds the error's message to `error` lines (off: a message can hold user data)                     |
| `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL`   | `false`    | `true` or `1` writes spans [next to an OpenTelemetry SDK](#next-to-an-opentelemetry-sdk) too                    |
| `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS` | none       | the hosts whose requests from your app carry a `traceparent` header, or `*` ([below](#requests-your-app-sends)) |
| `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS`  | `false`    | `true` or `1` records the host and path of the requests your app sends (never the query)                        |
| `PHARN_NODE_DIAGNOSTICS_ENABLED`           | `true`     | `false` or `0` turns the agent off: nothing is patched and no config file is read                               |
| `PHARN_NODE_DIAGNOSTICS_CONFIG`            | none       | path to the one `.json` config file to load; skips the working-directory lookup                                 |
| `PHARN_NODE_DIAGNOSTICS_COMMIT`            | none       | the commit the process runs, 7 to 40 hexadecimal characters (see below)                                         |

The same keys (`output`, `outputMaxBytes`, `intervalMs`, `queueBound`, `spanBuffer`, `errorMessages`,
`spansWithOtel`, `traceparentHosts`, `outboundTargets`, `enabled`) can go in `pharn-node-diagnostics.config.json` in the
working directory. The file is JSON only and is parsed,
never executed: a `pharn-node-diagnostics.config.js` is not read, and the agent prints one warning naming
`pharn-node-diagnostics.config.json` when it finds one. An unknown `PHARN_NODE_DIAGNOSTICS_*` variable prints one warning on
stderr that lists the valid names, and is ignored; `PHARN_NODE_DIAGNOSTICS_TOKEN`, `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`, `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR`,
`PHARN_NODE_DIAGNOSTICS_OBSERVATORY`, `PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL`, `PHARN_NODE_DIAGNOSTICS_DEBUG`, `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`, `PHARN_NODE_DIAGNOSTICS_PHARN_URL`, `PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION`, `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` and
`PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL`, which `pharn-node-diagnostics serve` reads, are ignored without a warning; `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY` is not one of them and gets the warning. When `PHARN_NODE_DIAGNOSTICS_CONFIG` is set,
`pharn-node-diagnostics.config.json` in the working directory is not read, and a problem with the pinned file
(including an extension other than `.json`) disables the agent like any invalid value. An invalid value disables the agent with one
`[pharn-node-diagnostics] agent disabled: ...` line on stderr; your app keeps running. `PHARN_NODE_DIAGNOSTICS_ENABLED=false`
or `PHARN_NODE_DIAGNOSTICS_OUTPUT=none` turns the agent off before it patches anything or reads a config file.
`enabled: false` or `output: "none"` in a config file is only known once the file is read, so
request tracing is switched on until then.

A file output never grows past `PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES`: before a line would take it past the
bound, the agent renames it to `<file>.1` (replacing an older `.1`) and continues in a new file
created with mode `0600`, so at most twice the bound is on disk. Rotation happens between lines,
so no line is split. If the rename fails, the agent is disabled with one
`[pharn-node-diagnostics] agent disabled: ...` line.

The agent reads the commit the process runs once, at start: `PHARN_NODE_DIAGNOSTICS_COMMIT`, or else
`vcs.ref.head.revision` (or its deprecated name, `vcs.repository.ref.revision`) in
`OTEL_RESOURCE_ATTRIBUTES`, or else the first of these variables that hosting platforms set to the
deployed commit in the running process: `VERCEL_GIT_COMMIT_SHA` (Vercel), `RENDER_GIT_COMMIT`
(Render), `RAILWAY_GIT_COMMIT_SHA` (Railway), `HEROKU_BUILD_COMMIT` and `HEROKU_SLUG_COMMIT`
(Heroku, with dyno metadata on). Only the first one set is used. A value that is not 7 to 40
hexadecimal characters is ignored and counted, with one `[pharn-node-diagnostics] warning:` line on stderr; the
process starts normally. A revision in `OTEL_RESOURCE_ATTRIBUTES` may name something else (`HEAD`,
`123`): one that is not a commit is passed over when a platform variable is set, and ignored and
counted only when none is. An `OTEL_RESOURCE_ATTRIBUTES` that is not a valid list is ignored whole,
as the OpenTelemetry specification asks, with one warning; the platform variables then still count.
The agent never runs `git` and never reads `.git`, so with none of these set no commit is recorded.
Set `PHARN_NODE_DIAGNOSTICS_COMMIT` from your build or deploy script, for example
`PHARN_NODE_DIAGNOSTICS_COMMIT=$(git rev-parse HEAD)`, wherever no platform variable is set for you.

Before its first sample, span or handled error, a process writes one header line, with its Node.js
version and, when there is one, the commit:
`{"type":"header","pid":4100,"nodeVersion":"22.18.0","commit":"fa1eade47b73733d6312d5abfad33ce9e4068081"}`,
or `{"type":"header","pid":4100,"nodeVersion":"22.18.0","commitIgnored":1}` for an ignored value.
With neither, a process that ends before any of those lines writes no header line. The
collector attaches the commit to every window, span and error of that process (`commit`), the dashboard
header shows the short sha or "commit unknown", and the OTLP resource carries it as
`vcs.ref.head.revision`.

`PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0` keeps the samplers and the backpressure probe and drops request tracing,
its per-request CPU cost included: nothing wraps `http.Server`, no span line is written and
`currentTraceId()` returns `undefined` unless an OpenTelemetry span is active. The request counter
stays on (`requests` on each sample line). Like `PHARN_NODE_DIAGNOSTICS_ENABLED`, the variable is read before
anything is patched; `spanBuffer: 0` in a
config file switches tracing off once the file is read. Any other value caps the span lines written
per interval; the rest are counted in the sample line's `dropped.spans`. A smaller buffer also
shortens the burst each tick spends serializing
spans under load (see [`docs/LIMITS.md`](./docs/LIMITS.md) §1).

### Report errors your app handled

Most errors never crash the process: a framework catches them and answers 500. The agent sees the
500 span, not the error behind it. Hand the error to `captureError` where your framework catches it,
and it becomes an `error` line with origin `handled` and the request's `traceId`, so the dashboard
ties it to that request:

```js
// Express
import 'pharn-node-diagnostics/agent'; // first, so the agent is running
import { errorMiddleware, requestMiddleware } from 'pharn-node-diagnostics/express';

app.use(requestMiddleware); // before your routes
// ... your routes
app.use(errorMiddleware); // after your routes
```

```js
// Fastify
import 'pharn-node-diagnostics/agent'; // first, so the agent is running
import { pharnNodeDiagnosticsPlugin } from 'pharn-node-diagnostics/fastify';

app.register(pharnNodeDiagnosticsPlugin); // before your hooks, routes and other plugins
```

The Express middlewares and the Fastify plugin report the errors for you and add `route`, the matched
route's pattern (`/users/:id`), to the request's span and errors. They leave out an error whose
`statusCode` or `status` is 400 to 499, such as a failed validation. In Express a mounted router's
mount path is left out of `route`; in Fastify a plugin's prefix is included. The rules are in
`docs/API.md`, for [Express](./docs/API.md#pharn-node-diagnosticsexpress) and
[Fastify](./docs/API.md#pharn-node-diagnosticsfastify).

For Hono on Node.js, `app.onError(errorHandler(routePath))`, with `errorHandler` from
`pharn-node-diagnostics/hono` and `routePath` from `hono/route`, reports each error, except one with a 4xx
status on a request served by `@hono/node-server`, and adds `route` to the requests that fail; see
[`docs/API.md`](./docs/API.md#pharn-node-diagnosticshono).

For NestJS, on its Express or Fastify adapter, wrap the exception filter that answers with
`exceptionFilter` from `pharn-node-diagnostics/nestjs`:
`app.useGlobalFilters(exceptionFilter(new BaseExceptionFilter(app.getHttpAdapter())))`, before your other
global filters. It reports each exception, except one with a 4xx status, and adds `route` to the requests
that fail. Wrap your own filters too: Nest runs only one filter per exception. See
[`docs/API.md`](./docs/API.md#pharn-node-diagnosticsnestjs).

For Next.js (15 and later), call `reportNextError(error, request, context)`, from
`pharn-node-diagnostics/pharn`, in `onRequestError` in `instrumentation.ts`. It passes each error to the agent
and adds `route`, the route's template (`/blog/[slug]`), to the requests that fail. When
`PHARN_NODE_DIAGNOSTICS_PHARN_KEY` is set for the app, it also sends the error to pharn.dev. Do not also give a key to
the `pharn-node-diagnostics serve` that reads the app's output: the error would be counted twice.

`captureError` accepts any value, never throws, and does nothing while the agent is not running. It never
waits on the output, and it writes at most 10 lines a second: the rest are counted in the sample line's
`dropped.errors`. The recipes, the Next.js one included, are in
[`docs/API.md`](./docs/API.md#reporting-handled-errors-captureerror); each but Hono's and NestJS's has a
runnable example under [`examples/`](./examples/).

### Requests your app sends

While your app serves a request, each HTTP request it sends (`node:http`, `node:https`, `fetch`,
`undici`) gets a span of its own: `kind: 'client'`, the method, the status and the time to the response
headers. There is nothing to configure.

To follow a request into another of your services that runs Pharn Node Diagnostics, or any tracer that reads W3C
`traceparent`, name its host:

```bash
PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS=orders.internal,10.0.0.7 node --import pharn-node-diagnostics/agent app.mjs
```

Requests to those hosts then carry the trace id and the span's id, and both services report one trace.
A host is an exact name, without a port, a path or a wildcard; an IPv6 address goes in brackets
(`[fd00::7]`); `*` alone is every host, third parties included. This allowlist is also the switch: it is
empty by default, and then no request is changed. Pharn Node Diagnostics never replaces a `traceparent` your app set.

`PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1` also records the host and the path, without the query, of each request.
It is off by default, because they can name your customers and internal services. What is not covered is
in [`docs/LIMITS.md`](./docs/LIMITS.md#3-what-the-data-can-and-cannot-tell-you).

### Next to an OpenTelemetry SDK

Pharn Node Diagnostics works alone or in a process that also runs an OpenTelemetry SDK for Node.js.

- **Pharn Node Diagnostics alone:** nothing here applies. Pharn Node Diagnostics traces each request with its own trace
  id, or the one of an incoming `traceparent`.
- **Next to an SDK:** when an OpenTelemetry tracer provider is registered in the process, before or
  after the agent starts, Pharn Node Diagnostics uses its trace ids and leaves request tracing to it. There is
  nothing to import or configure. An error line, and `currentTraceId()`, carry the trace id of the
  active OpenTelemetry span, so you can look the error up in your tracing backend. Pharn Node Diagnostics writes no
  request spans, for requests received or sent, so none is traced twice, and it adds no `traceparent`
  header, because the SDK sends its own. The first time it skips any, it prints one
  `[pharn-node-diagnostics] warning:` line on stderr.

Next to an SDK you keep the samples, the alerts, the errors with their `route`, and the request
counts sent to pharn.dev (`traffic`). You lose what Pharn Node Diagnostics builds from its own spans: the
dashboard's request waterfall, the request time per route (so the route part of the
[commit comparison](./docs/LIMITS.md#10-a-regression-tied-to-a-commit)), and the traces that
`pharn-node-diagnostics serve --otlp-endpoint`, `--otlp-observatory` and `createOtlpTraceExporter` export.

`PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1` (`spansWithOtel` in the config file) writes Pharn Node Diagnostics' spans as well. Set it
when the registered provider does not trace your HTTP server: an SDK with manual spans only, or an error
tracker built on OpenTelemetry. When both tracers record a request and Pharn Node Diagnostics exports to the same
backend as the SDK, that backend gets it twice. A Pharn Node Diagnostics span has the OpenTelemetry trace id only when
the request came with a `traceparent`, or when an error was reported, `currentTraceId()` was called or the
app sent an HTTP request while it ran. `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS` stays without effect. What Pharn Node Diagnostics
cannot detect is in [`docs/LIMITS.md`](./docs/LIMITS.md) §3.

---

## What you get

| Capability          | What it covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Import                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| **Runtime samples** | Event loop delay beyond the 10 ms timer interval (min, max, mean, p50, p99; an idle loop reads close to 0); memory (`heapUsed`, `heapTotal`, `rss`, `external`, `arrayBuffers`); GC count, total and max pause and counts by kind (V8 heap space statistics: `sampleHeapSpaces()`, not on the line)                                                                                                                                                                                                                                                                                                                                                                                                                                 | `pharn-node-diagnostics/agent`         |
| **Backpressure**    | How often and how long writes stalled, grouped by the call site that wrote. Covers `Writable` subclasses, `fs.WriteStream`, `Duplex`, `Transform`, `PassThrough`, `net.Socket`, `tls.TLSSocket`, `http.ServerResponse` and `http.ClientRequest`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `pharn-node-diagnostics/agent`         |
| **Request tracing** | Each request to a `node:http` or `node:https` server gets a trace id, carried by `AsyncLocalStorage` with no code change; an inbound `traceparent` sets its trace id and parent span id. Spans record method, the first 256 characters of the requested path (no query), status and duration, plus the route's pattern as `route` with the middlewares of `pharn-node-diagnostics/express`, the plugin of `pharn-node-diagnostics/fastify` or, for requests that fail, the handler of `pharn-node-diagnostics/hono`, the filter of `pharn-node-diagnostics/nestjs` or, on Next.js, `reportNextError`. Each HTTP request the app sends meanwhile gets [a span of its own](#requests-your-app-sends). `currentTraceId()` reads the id | `pharn-node-diagnostics/agent`         |
| **Uncaught errors** | An uncaught exception, an unhandled rejection or an error that ends a worker thread becomes one `error` line, written synchronously before the process exits: `class`, `causes` (the class names of up to 3 errors behind it), `code` (letters, digits and `_` only), `origin` (`uncaught` or `rejection`), up to 32 `frames` (`file`, `line`, `column`, `function`) parsed from the stack, the `traceId` of the request in progress and a `timestamp`; the `message` only with `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1`. The agent listens on `uncaughtExceptionMonitor` and, on each worker, `events.errorMonitor` only, so the process exits, or keeps running, exactly as it would without the agent                           | `pharn-node-diagnostics/agent`         |
| **Handled errors**  | `captureError(error)` from your framework's error handler (`errorMiddleware` from `pharn-node-diagnostics/express`, `errorHandler` from `pharn-node-diagnostics/hono`, `pharnNodeDiagnosticsPlugin` from `pharn-node-diagnostics/fastify`, `exceptionFilter` from `pharn-node-diagnostics/nestjs`, `reportNextError` in Next.js `onRequestError`) writes the same `error` line with origin `handled` and the request's `traceId`; the same error object once per request or `runWithTrace` call, at most 10 a second, the rest counted in `dropped.errors`                                                                                                                                                                          | `pharn-node-diagnostics/agent`         |
| **Loss accounting** | Output queues are bounded and drop the oldest lines; every sample line carries cumulative `dropped: { samples, spans }` counters (plus `errors` once handled errors went over the cap)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `pharn-node-diagnostics/agent`         |
| **V8 and memory**   | On-demand heap snapshots (`takeHeapSnapshot`), allocation sampling (`sampleAllocations`) and a `node --trace-deopt` output parser (`createDeoptParser`; `pharn-node-diagnostics serve` uses it for the lines on its input); snapshot summaries, diffs and stack-trace symbolization in a Worker Thread pool come from `pharn-node-diagnostics/analyzer`                                                                                                                                                                                                                                                                                                                                                                             | `pharn-node-diagnostics/agent`         |
| **Collector**       | Fixed time windows with integer math, threshold alerts, alert sinks (stdout, file, webhook), opt-in persistence of recent windows to an append-only file                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `pharn-node-diagnostics/collector`     |
| **Dashboard**       | Vanilla JS, no framework, no bundler, live over Server-Sent Events: latest event loop, memory, GC and backpressure figures, or those of a picked time range, with the top stalling call sites, uncaught and handled errors, alerts, deoptimized functions, and a waterfall of recent requests                                                                                                                                                                                                                                                                                                                                                                                                                                       | `pharn-node-diagnostics/dashboard`     |
| **Custom rules**    | User rules run in an `isolated-vm` sandbox in a child process, with a memory limit, a timeout and capped results; `pharn-node-diagnostics serve --rules` raises their findings as alerts. `isolated-vm` is an optional peer dependency                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `pharn-node-diagnostics/plugin-runner` |
| **OpenTelemetry**   | Opt-in OTLP/HTTP JSON export of windows as metrics and spans as traces, batched into bounded requests with dropped items counted, using Node core `fetch` and `zlib` only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `pharn-node-diagnostics/otel`          |

[`FEATURES.md`](./FEATURES.md) lists the full scope with the status of each item.

### OpenTelemetry metrics

`createOtlpMetricsExporter` (or `toOtlpMetrics`) turns each collector window into one data point
per metric, as integer `asInt` values. Gauges are stamped at the window end. Sums are delta and
monotonic, and their interval is the window. A field the window does not carry gives no point: a
window restored from a file written by 0.4.x or earlier has no `eventLoop.min`, `eventLoop.p50` or
`gc.kinds`.

| Metric                                            | Type  | Unit           | Window field              |
| ------------------------------------------------- | ----- | -------------- | ------------------------- |
| `pharn_node_diagnostics.event_loop.lag.max`       | gauge | `ns`           | `eventLoop.max`           |
| `pharn_node_diagnostics.event_loop.lag.p99`       | gauge | `ns`           | `eventLoop.p99`           |
| `pharn_node_diagnostics.event_loop.lag.mean`      | gauge | `ns`           | `eventLoop.mean`          |
| `pharn_node_diagnostics.event_loop.lag.min`       | gauge | `ns`           | `eventLoop.min`           |
| `pharn_node_diagnostics.event_loop.lag.p50`       | gauge | `ns`           | `eventLoop.p50`           |
| `pharn_node_diagnostics.memory.heap_used.last`    | gauge | `By`           | `memory.heapUsedLast`     |
| `pharn_node_diagnostics.memory.heap_used.max`     | gauge | `By`           | `memory.heapUsedMax`      |
| `pharn_node_diagnostics.memory.rss.last`          | gauge | `By`           | `memory.rssLast`          |
| `pharn_node_diagnostics.memory.rss.max`           | gauge | `By`           | `memory.rssMax`           |
| `pharn_node_diagnostics.gc.pause.max`             | gauge | `ns`           | `gc.maxPause`             |
| `pharn_node_diagnostics.backpressure.stall.max`   | gauge | `ns`           | `backpressure.maxStall`   |
| `pharn_node_diagnostics.gc.count`                 | sum   | `{collection}` | `gc.count`                |
| `pharn_node_diagnostics.gc.kinds.minor`           | sum   | `{collection}` | `gc.kinds.minor`          |
| `pharn_node_diagnostics.gc.kinds.major`           | sum   | `{collection}` | `gc.kinds.major`          |
| `pharn_node_diagnostics.gc.kinds.incremental`     | sum   | `{collection}` | `gc.kinds.incremental`    |
| `pharn_node_diagnostics.gc.kinds.weakcb`          | sum   | `{collection}` | `gc.kinds.weakcb`         |
| `pharn_node_diagnostics.gc.pause.total`           | sum   | `ns`           | `gc.totalPause`           |
| `pharn_node_diagnostics.backpressure.events`      | sum   | `{event}`      | `backpressure.events`     |
| `pharn_node_diagnostics.backpressure.stall.total` | sum   | `ns`           | `backpressure.totalStall` |
| `pharn_node_diagnostics.window.samples`           | sum   | `{sample}`     | `count`                   |
| `pharn_node_diagnostics.window.late_samples`      | sum   | `{sample}`     | `late`                    |

The resource carries `service.name` (option `serviceName`, else `OTEL_SERVICE_NAME`, else
`service.name` in `OTEL_RESOURCE_ATTRIBUTES`, else `pharn-node-diagnostics`), `service.version` when
`OTEL_RESOURCE_ATTRIBUTES` has one, `service.instance.id` (option `serviceInstanceId`, default a
random UUID generated once per process), `host.name` and `process.pid`, so several instances of one
service stay separate series.
When every window of a request names the same commit, the resource also carries it as
`vcs.ref.head.revision` (the OpenTelemetry VCS attribute for a revision); the trace exporter does
the same for spans.
`host.name` and `process.pid` describe the process that runs the exporter. In the usual setup that
is the collector process you wire the exporter into, not the monitored app, so they identify the
collector; set `serviceInstanceId` when you need to tell the monitored instances apart.
Otherwise the trace exporter's resource carries `service.name` and `service.version` only.

The service name and version come from the environment of the process that creates the exporter: give a
separate collector process the app's variables. An exporter sends no other attribute it finds in
`OTEL_RESOURCE_ATTRIBUTES`, so an environment name there (`deployment.environment.name`) is never sent.

When you upgrade from 0.6.0 or earlier, a process that already sets `OTEL_SERVICE_NAME` (or
`service.name` in the list) sees its Pharn Node Diagnostics series and traces move from the service `pharn-node-diagnostics` to
that name: change the dashboards and alerts that filter on `service.name=pharn-node-diagnostics`, or pass
`serviceName: 'pharn-node-diagnostics'` to keep the old name.

#### What each profile sends

Both exporters take `profile: 'default'` (the default) or `profile: 'metadata'`:

| Sent                                              | `default`                                             | `metadata`                                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Span name                                         | method and path                                       | the method, then `http.route` when it is sent                                                                        |
| `http.request.method`                             | yes                                                   | yes; anything that is not an HTTP method is `_OTHER`, in a span `HTTP`                                               |
| `url.path` (the raw path, first 256 characters)   | yes                                                   | no                                                                                                                   |
| `server.address` (the host a request was sent to) | only with `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1` | no                                                                                                                   |
| `http.route` (`/users/:id`)                       | no                                                    | when the span has one ([framework integrations](#report-errors-your-app-handled)) that does not look private (below) |
| Span ids, start, end, status                      | yes                                                   | yes                                                                                                                  |
| `service.name`, commit (`vcs.ref.head.revision`)  | yes                                                   | yes; a commit only when it is 7 to 40 hexadecimal characters                                                         |
| `service.version`                                 | when set                                              | when set, unless it looks like a random token and is not a commit                                                    |
| `service.instance.id` (metrics)                   | yes                                                   | yes; one you set goes as a hash of it, unless it is a UUID of version 4, 5, 7 or 8                                   |
| `host.name`, `process.pid` (metrics)              | yes                                                   | no                                                                                                                   |
| The metrics above                                 | yes                                                   | yes                                                                                                                  |

The span of a request your app sent is named by its method alone, without `url.path`, unless the agent ran
with `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1`.

Neither sends a query string, a header, a body or anything about an error. `service.name` is sent as
set, and so is `serviceInstanceId` with the `default` profile. With `metadata`, a
`serviceInstanceId` that is not a UUID of version 4, 5, 7 or 8, such as a host name, is sent as a UUID
made from its SHA-256; versions 1 and 6 can hold the machine's MAC address. The same value always
gives the same UUID, so instances stay apart. It does not show the name, but someone who guesses the
name can confirm it; a random UUID (the default) rules that out.

Each request also names the Pharn Node Diagnostics and Node.js versions
(`user-agent: pharn-node-diagnostics/<version> node/<version>`), unless you set a `user-agent` in `headers`. Bodies
are gzipped for an endpoint on `pharn.dev` and plain JSON elsewhere. `compression: 'gzip'` or `'none'`
on an exporter changes that, and so does `OTEL_EXPORTER_OTLP_COMPRESSION` for an exporter without the
option.

The `metadata` profile leaves out a route template that is empty or holds whitespace, a control
character, an email address, a query (`?name=value`), a UUID, 9 or more digits in a row, or a run that
looks like a random token (a route declared as `'/webhook/' + secret`). The span is then named by its
method alone. This is a heuristic: a short or word-like secret in a route is sent.

The `metadata` profile is forced, whatever `profile` says and whatever the endpoint, once the process
has a pharn.dev key: `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` or `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY` in its environment, or a key
your code passes to `pharn-node-diagnostics/pharn`. An exporter looks for a key when it is created and
again for each batch, so one that dotenv loads later counts from the next batch on. Removing the key
does not turn the profile off again. That covers every OTLP exporter in the process, one that sends to
another backend included. An endpoint on `pharn.dev` forces it too.

Pharn Node Diagnostics cannot see a pharn.dev key that you pass only in `headers` and send through a proxy, nor one
in the options of `reportNextError`, `reportError` or `wrapHandler` before the first request they start:
set `profile: 'metadata'` yourself.

---

## How it fits together

```mermaid
flowchart LR
  subgraph app["your process"]
    code["app code"] --- agent["agent<br/>samplers, HTTP tracing,<br/>bounded output"]
  end
  subgraph second["a second process (or the same one)"]
    collector["collector<br/>windows, alerts, sinks"] --> dashboard["dashboard<br/>SSE to the browser"]
    collector -.-> otel["otel<br/>(opt-in)"]
    collector <-. "windows out, findings back<br/>as alerts" .-> rules["plugin-runner<br/>(opt-in, your rules<br/>in a sandbox)"]
  end
  agent -- "NDJSON" --> collector
```

The agent never waits for the consumer: if the reader is slow, the agent drops the oldest queued
lines and counts them, so a slow consumer cannot slow your app. On Windows, where Node writes a
stdout pipe synchronously, the agent writes that pipe itself from libuv's thread pool, so a stalled
reader holds one pool thread until it reads again (see [`docs/LIMITS.md`](./docs/LIMITS.md)).

Pharn Node Diagnostics is one npm package: the twelve modules are subpath exports, shipped as both ESM and
CommonJS. `analyzer` runs its CPU-heavy work in Worker Threads. See
[`ARCHITECTURE.md`](./ARCHITECTURE.md) for the data flow and module boundaries.

### Optional: send production errors to pharn.dev

Nothing above needs an account, and nothing leaves your machine unless an endpoint is named, by you or
by an `OTEL_EXPORTER_OTLP_ENDPOINT` already in the environment of `pharn-node-diagnostics serve`. If you have a
pharn.dev workspace, Pharn Node Diagnostics can send it your errors, grouped by
[signature](./docs/API.md#pharn-node-diagnosticscollector), so it can point at the line and the commit.
It is off until you set a key. Two entry points send with it: `pharn-node-diagnostics/observatory` inside
your app's process, and `pharn-node-diagnostics serve` as a second process. The agent ignores the key, and the OTLP
exporters you create read it only to force their [`metadata` profile](#what-each-profile-sends).

**In production: inside your app's process.** Load the observatory entry instead of the agent's:

```bash
PHARN_NODE_DIAGNOSTICS_PHARN_KEY=<key> node --import pharn-node-diagnostics/observatory dist/server.js
```

It runs the agent as usual, and the collector and the sender in one worker thread, so there is no pipe
and no second process. Nothing is written to stdout. Without a key it starts nothing and prints one line
on stderr. What it needs:

- **Source maps next to the built files,** as your build writes them (`dist/server.js.map`), so that
  frames name your source files. A built file or source map over 8 MiB leaves its frames unmapped
  (`pharn-node-diagnostics serve` reads up to 32 MiB).
- **The working directory at the root of the repository.** Frame paths are relative to it. Set
  `PHARN_NODE_DIAGNOSTICS_REPO_ROOT` when the app starts elsewhere, and `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` in a monorepo (below).
- **The commit,** from `PHARN_NODE_DIAGNOSTICS_COMMIT` or a variable your platform sets
  ([Configuration](#configuration)).

Load it with the `node` flag, not through `NODE_OPTIONS`, which would start it in `npm` too. When the
process exits, also by a crash, the last errors are sent first, for at most 2 seconds, with the request
counts up to the last sample (one a second).

A container stop sends `SIGTERM`. Without a handler for it in your app, or for `SIGINT`, nothing more
is sent: the handled errors and request counts of the last 10 seconds at most are lost. An uncaught
error that ends the process is still sent, because the process then goes through its normal exit. In
your own shutdown handler, stop accepting requests first, then wait for `close()`:

```js
import { close } from 'pharn-node-diagnostics/observatory';

// `server` is your app's HTTP server.
process.on('SIGTERM', () => {
  server.close(async () => {
    await close();
    process.exit(0);
  });
});
```

`server.close()` waits for every open connection: end long-lived ones, such as WebSockets, yourself.

**As a second process.** `pharn-node-diagnostics serve` sends the same, next to the live dashboard:

```bash
node --import pharn-node-diagnostics/agent app.mjs | PHARN_NODE_DIAGNOSTICS_PHARN_KEY=<key> npx pharn-node-diagnostics serve --repo-root .
```

The command sets the key for `pharn-node-diagnostics serve` only. Keep it out of the app's own environment when the app calls
`reportNextError`, `reportError`, `wrapHandler` or `countRequest`: they send from the app when the key is set
there, and an error or request that `pharn-node-diagnostics serve` also reads is then counted twice.

The key alone sends errors and request counts. With `pharn-node-diagnostics serve`, `--otlp-observatory` also sends metrics and traces with
it, in the `metadata` profile ([`pharn-node-diagnostics serve`](#pharn-node-diagnostics-serve), "OpenTelemetry export").

With `pharn-node-diagnostics serve`, keep `--repo-root` (or `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`) next to the key, pointing at the checkout of the commit
the app runs. Without it every frame is sent with its function name only, no file or line, so
pharn.dev cannot match an error to the commit or pull request that caused it, or to a fix run.
`pharn-node-diagnostics serve` warns about this once at start, and the dashboard's header counts the requests
pharn.dev accepted whose errors were all sent without a frame in your own code.

Every 10 seconds either one sends one request with the errors seen since the last one: per group the
class, code, origin (`uncaught`, `rejection`, `handled`), frames (repository-relative path, line,
column, function name), commit, count, first and last seen, per commit the number of requests it
served (a count only; from an older agent, a lower bound when it dropped spans), and once the Node.js
version of the process that sends. The request's `user-agent` names the Pharn Node Diagnostics and Node.js versions. In
that request never the message, the stack text, variable values, request paths, headers, host names or absolute paths, nor
a class name, code or function name that looks like a random token. The payload is built from an allow-list and checked against
[`docs/schema/production-errors.v1.json`](./docs/schema/production-errors.v1.json). With
`PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION=2` it sends
[`production-errors.v2.json`](./docs/schema/production-errors.v2.json) instead: a random batch id, so
a request sent twice can be told from two, the Pharn Node Diagnostics version, and the Node.js version of your app.
Version 1 is the default. The link speaks HTTPS
only, follows no redirect, and a slow or failing pharn.dev never delays your app's requests: it costs
`pharn-node-diagnostics serve` a counter (`pharn.dropped` on its `counts:` line), and your app at most 2 seconds when
it exits under the observatory entry. The rules are in
[`docs/decisions/0001-PHARN-DEV-LINK.md`](./docs/decisions/0001-PHARN-DEV-LINK.md) (Pharn Node Diagnostics as the
Node.js client of pharn-observatory:
[`0003-OBSERVATORY-CLIENT.md`](./docs/decisions/0003-OBSERVATORY-CLIENT.md)), the in-process
API in [`docs/API.md`](./docs/API.md), and what the link cannot tell in
[`docs/LIMITS.md`](./docs/LIMITS.md) section 6.

**Error messages, redacted (off by default).** `pharn-node-diagnostics serve` can also send error messages, apart from
the error groups, to an address you name. Run the app with `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1`, and next to
`PHARN_NODE_DIAGNOSTICS_PHARN_KEY` give `pharn-node-diagnostics serve` both of these:

- `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES=1` turns it on.
- `PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL` is the full address the messages are posted to, as OTLP log records with
  the key. There is no default. `https:`, or `http:` to a loopback host. It must not be the address the
  error groups go to.

Each message is redacted in the `pharn-node-diagnostics serve` process first: plain words and short numbers stay, known
secrets, labelled values and long numbers are masked, and anything else, such as an email or IP address,
becomes an id. The first message of each error group in each 10 s window is sent. Redaction is best
effort: a name, or a password of letters only with no label, is sent, and whoever runs the endpoint can
work out ids of guessable values, because it gets your key. Read [`docs/LIMITS.md`](./docs/LIMITS.md)
section 6 before you turn it on; the rules are in [`docs/API.md`](./docs/API.md#pharn-node-diagnosticspharn).

**An app in a monorepo.** pharn.dev looks a frame's path up from the root of the repository. When the
app lives in a folder of it, name that folder, so `app/page.tsx` is sent as `apps/web/app/page.tsx`.
From the app's folder:

```bash
node --import pharn-node-diagnostics/agent app.mjs | PHARN_NODE_DIAGNOSTICS_PHARN_KEY=<key> npx pharn-node-diagnostics serve --repo-root . --repo-subdir apps/web
```

`PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` does the same, for `pharn-node-diagnostics serve`, the observatory entry, `reportNextError`,
`reportError` and `wrapHandler` (below). On Vercel,
set it to the project's Root Directory, then look at the paths of the first error: this was not yet
checked on a real deployment ([`docs/LIMITS.md`](./docs/LIMITS.md) section 8). Leave it unset when the root (`--repo-root`, or
`reportNextError`'s `root`) is already the root of the repository: the folder is always added, so it
would appear twice. A value that starts with `/`, has a `..`, is over 200 characters or has a
character that pharn.dev does not accept in a path gives one warning, and the paths are sent without
it. Setting it changes the signature of every error with an in-app frame, so those errors form new
groups once.

On a serverless function there is no pipe into `pharn-node-diagnostics serve`. For Next.js, report each error from
`onRequestError` in `instrumentation.ts` with `reportNextError` from `pharn-node-diagnostics/pharn`,
which hands its request to the platform's `waitUntil` and sends repeats within a second as one
count; the recipe is in
[`examples/nextjs-app`](./examples/nextjs-app/README.md#on-a-serverless-function).

An error rate also needs the number of requests. On a function, call `countRequest()` from the same
module first thing in each route handler, Server Action or per-request page. It only adds to a
counter: the count goes with the next error, or on its own at most once a minute. Two calls in one
request count it twice: a Server Action that calls `revalidatePath` or sets a cookie renders its
page again in the same request, so leave the call out of that action when the page has it.

On a function without Next.js, such as AWS Lambda, wrap the handler:

```ts
import { wrapHandler } from 'pharn-node-diagnostics/pharn';

export const handler = wrapHandler(async (event) => {
  // your code
});
```

Set `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` and `PHARN_NODE_DIAGNOSTICS_COMMIT` in the function's environment. Pharn Node Diagnostics reads no commit
from a variable that Lambda sets, so without `PHARN_NODE_DIAGNOSTICS_COMMIT` the errors name none. The wrapper counts
each invocation, reports an error the handler throws, and waits for the request to end before it
returns, because Lambda freezes the instance then; it stops waiting 500 ms before the function's
timeout. The handler's result or error stays the same,
whatever happens to the request. The handler must be async: one that answers through a callback is not
supported. A handler that catches its errors itself calls `await reportError(error)` before it returns.
Nothing of the event or the context is sent. This was not yet checked on AWS itself
([`docs/LIMITS.md`](./docs/LIMITS.md) section 7).

| Deploy                                                        | Request counts sent, so an error rate is possible    |
| ------------------------------------------------------------- | ---------------------------------------------------- |
| A server with `pharn-node-diagnostics/observatory` and a key  | Yes, from the agent's request counter                |
| A server piped into `pharn-node-diagnostics serve` with a key | Yes, from the agent's request counter                |
| Next.js on a serverless function, code calls `countRequest`   | Yes, approximate: the rate can read high or read low |
| Next.js on a serverless function, `reportNextError` only      | No, errors only                                      |
| A function without Next.js, handler in `wrapHandler`          | Yes, approximate: the rate can read high or read low |
| A function without Next.js, `reportError` only                | No, errors only                                      |
| Edge runtime code, or a function that calls none of these     | No                                                   |

What the count misses or counts twice is in [`docs/LIMITS.md`](./docs/LIMITS.md) section 7.

---

## Safety and limits

| Claim                                      | The check behind it                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The agent has no third-party dependencies  | An ESLint rule limits `src/agent` to `node:` builtins and its own files, and bars imports from the other modules                                                                                                                                                                                                                          |
| Every subpath loads as ESM and as CommonJS | `npm run check:exports` loads each `exports` entry via `import` and `require`                                                                                                                                                                                                                                                             |
| The published tarball is what we intend    | `npm run check:package` checks tarball contents, source maps and `engines.node` against `.nvmrc`                                                                                                                                                                                                                                          |
| Overhead is measured, not assumed          | `bench/overhead.mjs` (agent on versus off, several HTTP workloads) and `bench/soak.mjs` (leaks under load), run nightly. The benchmark fails the nightly run when it judges its budget to be `exceeded`; it is not a required check and never blocks a merge, so measure on your own workload. See [`bench/README.md`](./bench/README.md) |
| No secrets in the repository               | gitleaks on every push, plus CodeQL                                                                                                                                                                                                                                                                                                       |

- **Prototype patches are inert when disabled and never throw.** The backpressure probe wraps
  `write` on the stream prototypes and tracing wraps `Server.prototype.emit`, once per process.
  When the agent disables itself the wrappers stay in place and pass every call straight through,
  so a wrapper another library installed later keeps working.
- **The agent runs under the Node permission model.** The flags each module needs are in
  [`docs/PERMISSIONS.md`](./docs/PERMISSIONS.md).
- **Heap snapshots and traces can contain sensitive data.** See [`SECURITY.md`](./SECURITY.md),
  [`docs/THREAT-MODEL.md`](./docs/THREAT-MODEL.md) and [`docs/LIMITS.md`](./docs/LIMITS.md).

---

## Documentation

| Document                                         | What is in it                                                    |
| ------------------------------------------------ | ---------------------------------------------------------------- |
| [`FEATURES.md`](./FEATURES.md)                   | Full feature scope and status                                    |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md)           | Data flow and who may import what                                |
| [`docs/API.md`](./docs/API.md)                   | Every supported export, per subpath                              |
| [`docs/PERMISSIONS.md`](./docs/PERMISSIONS.md)   | Node permission-model flags per module                           |
| [`docs/LIMITS.md`](./docs/LIMITS.md)             | Cost, overhead and known limits                                  |
| [`docs/THREAT-MODEL.md`](./docs/THREAT-MODEL.md) | What Pharn Node Diagnostics defends against and what it does not |
| [`ROADMAP.md`](./ROADMAP.md)                     | Build order and status                                           |
| [`CHANGELOG.md`](./CHANGELOG.md)                 | Release notes                                                    |

---

## Contributing

Contributions are welcome. Start with [`CONTRIBUTING.md`](./CONTRIBUTING.md), which lists the rules
pull requests are checked against and how to build from source, then [`CLAUDE.md`](./CLAUDE.md) for
the hard constraints. Look for issues labeled `good-first-issue`. By participating you agree to
follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Security

Please do not open public issues for vulnerabilities. Report them privately as described in
[`SECURITY.md`](./SECURITY.md).

## License

[Apache-2.0](./LICENSE)
