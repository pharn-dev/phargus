# Connect Pharn Node Diagnostics to an application

Inspect package.json, Node version, actual start command and stdout logging. Run doctor
if Pharn Node Diagnostics is already installed. If the user supplied a compatible tarball
(version >=0.10.0 <0.11.0), install that. Otherwise check where 0.10.x is available:

```bash
npm view 'pharn-node-diagnostics@^0.10.0' version
git ls-remote https://github.com/pharn-dev/pharn-node-diagnostics.git 'refs/tags/v0.10.*'
```

Use the first source that has it:

1. npm, when the first command prints a version. Run this in the application:
   `npm install 'pharn-node-diagnostics@^0.10.0'`.
2. The release tag, when the first command fails with E404 and the second prints a line. Use the
   source build below, with `--branch` and the newest tag it printed added to git clone.
3. The main branch, when the first command fails with E404 and the second succeeds but prints
   nothing. Use the source build below as written.

Any other failure, such as a network or sign-in error, does not say that the version is missing.
Do not move on to the next source then: report the error and stop.

```bash
git clone --depth 1 https://github.com/pharn-dev/pharn-node-diagnostics.git /chosen/source/pharn-node-diagnostics
cd /chosen/source/pharn-node-diagnostics
git rev-parse HEAD
npm ci
npm pack
cd /app
npm install /chosen/source/pharn-node-diagnostics/pharn-node-diagnostics-0.10.0.tgz
```

`npm pack` builds the package and prints the file name: use that name when its version
differs. With NODE_ENV=production set, run `npm ci --include=dev`, because the build needs the
development dependencies. A version outside >=0.10.0 <0.11.0 means these skills are older than the package.
Update the skills instead of installing it.

Always name the version. Until the first release npm holds an empty 0.0.0 placeholder: a bare
`npm install pharn-node-diagnostics` installs it, and `npx pharn-node-diagnostics` fetches it
in a directory without the package. Installing from the repository's Git address does not work
either, because it has no built files.

Clone outside the application. The application's package.json then holds a `file:` path to the
tarball, so an install on another machine or in CI fails without that file. Tell the user,
name the commit `git rev-parse HEAD` printed, and suggest changing to the npm version once it
is published. Commit the tarball to their repository only if they agree.

Respect the application's existing package manager and lockfile: pnpm add and yarn add take the
same version or tarball path. The Pharn Node Diagnostics source itself is built with npm.

Load the agent before application code. CommonJS: node --require pharn-node-diagnostics/agent app.cjs.
ESM: node --import pharn-node-diagnostics/agent app.mjs. Adapt wrappers such as tsx or
framework runners to their actual Node launch. Only the main thread starts the agent;
worker threads are left untouched.

Prefer PHARN_NODE_DIAGNOSTICS_OUTPUT=/absolute/app/.pharn-node-diagnostics/raw.ndjson so ordinary logs cannot corrupt
the data stream. The parent directory must exist. File output rotates at
PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES (default 67108864, 64 MiB; 0 disables rotation) by moving the
file to `<file>.1`, keeping at most two files. An app piped into `serve` is the exception: `serve`
reads the agent's lines from stdout, so leave PHARN_NODE_DIAGNOSTICS_OUTPUT and the config key
`output` unset there. With a file output the dashboard stays empty, no rule or --alert fires and
nothing is exported, without a warning. Other agent settings:
PHARN_NODE_DIAGNOSTICS_INTERVAL_MS (default 1000), PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND (default 1024),
PHARN_NODE_DIAGNOSTICS_ENABLED (default true), PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER (default 1024; 0 switches HTTP
tracing off while keeping samplers), PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES (default false; keep off
unless the user wants error messages on error lines, since messages can hold user data),
and PHARN_NODE_DIAGNOSTICS_COMMIT (7-40 hex SHA; overrides auto-detected VERCEL_GIT_COMMIT_SHA,
RENDER_GIT_COMMIT, RAILWAY_GIT_COMMIT_SHA, HEROKU_BUILD_COMMIT and HEROKU_SLUG_COMMIT).

Three more settings are off by default. Turn one on only for its case:

- PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1 (config key `outboundTargets`): the user needs to
  know which service a slow outgoing request went to. It adds the host and path, never the
  query, to the spans of requests the app sends. They can name customers and internal
  services, and `serve --otlp-endpoint` exports them.
- PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS=orders.internal,10.0.0.7 (`traceparentHosts`): a
  trace has to continue in another service that reads W3C `traceparent`. Requests to those
  hosts carry the header. Give exact names without a port, path or wildcard, and an IPv6
  address in brackets in its shortest form, such as `[::1]`. Any other entry is an invalid value
  and disables the whole agent. `*` alone is every host, third parties included. It has no effect
  while an OpenTelemetry tracer provider is registered.
- PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1 (`spansWithOtel`): the app registers an OpenTelemetry
  tracer provider that does not trace its HTTP server, such as an SDK with manual spans only.
  With any provider registered the agent writes no request spans and warns once on stderr. Leave
  it off when the SDK traces HTTP: a backend that both export to would get each request twice.

Configuration files are JSON only: pharn-node-diagnostics.config.json in the working directory or an
explicit .json path in PHARN_NODE_DIAGNOSTICS_CONFIG (which never falls back). pharn-node-diagnostics.config.js is
no longer read and emits a warning if present. Unknown PHARN_NODE_DIAGNOSTICS_* variables warn (except
the CLI variables TOKEN, DEBUG, REPO_ROOT and REPO_SUBDIR, each with that prefix). The CLI's
PERSIST does warn when it reaches the agent; the warning is harmless. Invalid config values disable collection while the application
continues. Check stderr as well as startup.

The agent does not launch a dashboard. Two collector paths are supported:

1. Built-in CLI (`npx pharn-node-diagnostics serve [file|-]`): pipes app stdout through the collector
   while passing unrelated log lines through (unless --no-passthrough), or reads an
   NDJSON file. Supports --port (default 7070), --host (default 127.0.0.1),
   --token / PHARN_NODE_DIAGNOSTICS_TOKEN, --allowed-host, --window-ms, --max-line-bytes,
   --alert '<metric><op><threshold>[:<windows>]' (repeatable), and
   --repo-root / PHARN_NODE_DIAGNOSTICS_REPO_ROOT to symbolize error frames through source maps.
   --rules <file> (repeatable) runs diagnostic rules on the closed windows and needs
   isolated-vm in the application. Its file is not the alert JSON the collect helper takes:
   the pharn-node-diagnostics-rules skill describes both. --otlp-endpoint <url> sends windows
   and requests to an OpenTelemetry backend the user already has (below).
   Pharn Node Diagnostics 0.4+ adds --persist <file> / PHARN_NODE_DIAGNOSTICS_PERSIST: each closed window is appended to
   the file (at most 16 MiB) and restored when serve starts, so a serve that
   restarts on each deploy keeps the previous commit's windows. Without it, the first
   commit after a restart is a baseline: no "new since this commit" alert and no
   regression report until a later commit. A path that is not a file in an existing
   directory exits 1 before anything binds. A missing file is created with mode 0600; an
   existing file keeps its mode, so check it (`chmod 600 <file>`) before passing it.
2. Application-owned helper (`.pharn-node-diagnostics/tools/pharn-node-diagnostics.mjs collect --follow`): copy the
   entire bundled scripts directory to an application-owned location such as
   .pharn-node-diagnostics/tools, preserving sibling modules, and add an npm script invoking it. Use
   this path when tailing a dedicated file with structured JSON verification or
   configuring file/webhook alert sinks via --rules and --sinks. --follow keeps reading
   across the agent's rotation (it finishes `<file>.1`, then reads the new file); a
   truncated, removed or replaced file stops the run. Never leave an absolute
   path to a user's skill/plugin cache in the start command. Keep transient captures out
   of version control.

OTLP export is an option of `serve`; the collect helper exports nothing. Give --otlp-endpoint the
base address of an OTLP/HTTP endpoint, such as http://localhost:4318: v1/metrics and v1/traces
are added to it. A gRPC endpoint, usually port 4317, does not work. Request paths, the host
name and the pid are sent, so turn it on only when the user asked for that backend.
OTEL_EXPORTER_OTLP_ENDPOINT in the environment of `serve` turns it on too, also when it was set
for the app: give `serve` an empty one to keep it off. OTEL_EXPORTER_OTLP_HEADERS can hold
credentials, so never print or commit it. `serve` sends those headers to whichever endpoint it
uses, also one from --otlp-endpoint: when that is another backend than the headers were set for,
clear or replace them first. A live app has to be piped into `serve` with its output on stdout, as
above. A recording is exported too: `serve --otlp-endpoint <url> raw.ndjson` reads the file once, to
its end. `serve` names the destination on stderr at start, and
otlp.sent and otlp.dropped in its `counts:` line show what was delivered.

To see which functions V8 stopped running as optimized code, start the app with --trace-deopt
and pipe it into `serve`:

```bash
node --trace-deopt --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve
```

The dashboard lists them under Deoptimizations, with a count and the latest reason. The agent has
to write to stdout here, where V8 prints: a file output and the collect helper do not carry these
lines. Put the flag on the command line, because
NODE_OPTIONS refuses it. Use it for an investigation and not in the saved start recipe: V8's lines
can break agent lines, which are then lost.

Bind the dashboard to 127.0.0.1 by default. Non-loopback --host, OR any non-loopback
--allowed-host even when bound to 127.0.0.1, requires a token of at least 16 characters.
The dashboard is HTTP; use a tunnel or TLS proxy for remote access. Browsers sign in at
`/login#token=<token>` (the fragment never reaches the server; `/?token=` is rejected
with 401 and sets no cookie). Scripts use `Authorization: Bearer <token>`. The dashboard
answers only its bind address (plus localhost names for loopback); any other Host header
gets 421, a cross-origin /events request gets 403, and past 64 concurrent SSE clients new
connections receive 503. An SSH tunnel to the loopback port needs no allowed host.

Uncaught exceptions and unhandled rejections are recorded automatically. To record
handled errors in frameworks, call `captureError(err)` from `pharn-node-diagnostics/agent`
in an Express error handler or a Fastify `onError` hook, or use the integration for the
framework (`pharn-node-diagnostics/express`, `/fastify`, `/hono`, `/nestjs`), which also records
the route template. In a Next.js app that runs as a server, load the agent in `register()`
of `instrumentation.ts` and call `reportNextError(error, request, context)` from
`pharn-node-diagnostics/nextjs` in `onRequestError`, both only when `NEXT_RUNTIME` is `nodejs`.
With `output: 'standalone'`, add `addNextServerSourceMapsToTraces` from
`pharn-node-diagnostics/analyzer` in `next.config`, or error frames stay unmapped. A
serverless function is not supported: nothing reads the agent's output there.

Exercise an existing harmless application endpoint or its representative test workload,
wait for samples, and capture /events. Check metrics and expected incoming request spans.
Samples without spans, with an OpenTelemetry warning from the agent on stderr, are the documented
behaviour next to an OpenTelemetry SDK and not a broken setup (see
PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL above). With that setting on, spans have to appear:
investigate when they do not.
Restart using the saved recipe and repeat; successful imports alone do not verify setup.
Stop processes you started and close the collector/dashboard when the test finishes.

Helpers print their JSON result to stdout. When the user names a file for a result, such
as a summarize result in tool-result.json, redirect it to exactly that path. A relative
name is relative to the application directory: tool-result.json means /app/tool-result.json,
not /app/.pharn-node-diagnostics/tool-result.json or a file in the capture directory. .pharn-node-diagnostics/ holds raw
data, captures and copied tools, never a result the user asked for elsewhere. Check that
the named file exists before reporting setup as verified.

Under the Node permission model (`--permission`), grant `--allow-fs-write=<file>` (plus
`--allow-fs-write=<file>.1` and `--allow-fs-read=<file>` unless `PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES=0`).
`sampleAllocations` also requires `--allow-inspector`, which is unavailable under
`--permission` on Node 22. Tracing and samplers add measurable overhead, especially
promise-heavy work on Node 22. Use an application workload to quantify it; a successful
setup is not a zero-overhead claim.
