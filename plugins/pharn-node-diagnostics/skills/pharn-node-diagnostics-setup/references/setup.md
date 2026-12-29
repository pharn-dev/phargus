# Connect Pharn Node Diagnostics to an application

Inspect package.json, Node version, actual start command and stdout logging. Run doctor
if Pharn Node Diagnostics is already installed. Otherwise install the tested release from npm:

```bash
cd /app
npm install pharn-node-diagnostics@0.10.0
```

Respect the application's existing package manager and lockfile; for example
pnpm add pharn-node-diagnostics@0.10.0 or yarn add pharn-node-diagnostics@0.10.0. If the registry
is unavailable, build the release tag from source and install its tarball:

```bash
git clone --branch v0.10.0 --depth 1 https://github.com/pharn-dev/pharn-node-diagnostics.git /chosen/source/pharn-node-diagnostics
cd /chosen/source/pharn-node-diagnostics
npm ci
npm pack
cd /app
npm install /chosen/source/pharn-node-diagnostics/pharn-node-diagnostics-0.10.0.tgz
```

The source Pharn Node Diagnostics repository itself uses npm. If the user already supplied a compatible
tarball (version >=0.10.0 <0.11.0), use it.

Load the agent before application code. CommonJS: node --require pharn-node-diagnostics/agent app.cjs.
ESM: node --import pharn-node-diagnostics/agent app.mjs. Adapt wrappers such as tsx or
framework runners to their actual Node launch. Only the main thread starts the agent;
worker threads are left untouched.

Prefer PHARN_NODE_DIAGNOSTICS_OUTPUT=/absolute/app/.pharn-node-diagnostics/raw.ndjson so ordinary logs cannot corrupt
the data stream. The parent directory must exist. File output rotates at
PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES (default 67108864, 64 MiB; 0 disables rotation) by moving the
file to `<file>.1`, keeping at most two files. Other agent settings:
PHARN_NODE_DIAGNOSTICS_INTERVAL_MS (default 1000), PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND (default 1024),
PHARN_NODE_DIAGNOSTICS_ENABLED (default true), PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER (default 1024; 0 switches HTTP
tracing off while keeping samplers), PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES (default false; keep off
unless the user wants error messages on error lines, since messages can hold user data),
and PHARN_NODE_DIAGNOSTICS_COMMIT (7-40 hex SHA; overrides auto-detected VERCEL_GIT_COMMIT_SHA,
RENDER_GIT_COMMIT, RAILWAY_GIT_COMMIT_SHA, HEROKU_BUILD_COMMIT and HEROKU_SLUG_COMMIT).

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
