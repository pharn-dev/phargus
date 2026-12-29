# express-app example

Pharn Node Diagnostics watching a small HTTP app, end to end: one `import 'pharn-node-diagnostics/agent'` line in the app, a collector
that aggregates the agent's NDJSON into time windows and alerts, and the live dashboard.

The app uses `node:http` so the example adds no dependency. The agent works the same way in an
Express app: put `import 'pharn-node-diagnostics/agent'` (or `require('pharn-node-diagnostics/agent')`) first in the file that starts
your Express server and nothing else changes.

## Run it

From the repo root:

```bash
npm run build
node examples/express-app/index.mjs
```

The example has no `package.json` of its own: `pharn-node-diagnostics/agent`, `pharn-node-diagnostics/express`, `pharn-node-diagnostics/collector` and `pharn-node-diagnostics/dashboard`
resolve through the root package's `exports`, so they need the build above.

It starts two processes. `app.mjs` is the monitored app: it loads the agent, which writes NDJSON to
the app's stdout. `index.mjs` reads that stream into an `pharn-node-diagnostics/collector` collector (1 second windows,
an alert when the event loop lag reaches 50 ms) and serves `pharn-node-diagnostics/dashboard`. Both servers bind to
`127.0.0.1` only.

The app logs to its own stdout too (one plain-text line when it starts listening). The parent reads
the stream through `createNdjsonDecoder` and the collector, which skip and count every line that is
not agent data, so the app's own output does not break the collector.

## With the CLI

The same app works with the `pharn-node-diagnostics` command instead of `index.mjs`. Start it on its own, piped
into `pharn-node-diagnostics serve`. From the repo root, after `npm run build`:

```bash
APP_PORT=3000 node examples/express-app/app.mjs | node dist/esm/cli/bin.js serve
```

(`app.mjs` loads the agent itself. In your own project, with the package installed, the second
command is `npx pharn-node-diagnostics serve`.)

Started this way `app.mjs` has no parent process, so it logs its address to stderr and keeps
serving. `pharn-node-diagnostics serve` prints the dashboard address on stderr. There is no alert rule in this
mode; `index.mjs` is the version that configures one.

## Configuration

| Variable         | Default | Meaning                                                                                                           |
| ---------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `APP_PORT`       | `3000`  | Port of the app. `0` picks a free port. The default applies to `index.mjs`; `app.mjs` run on its own requires it. |
| `DASHBOARD_PORT` | `7070`  | Port of the dashboard. `0` picks a free port.                                                                     |

`PHARN_NODE_DIAGNOSTICS_INTERVAL_MS` is passed to the agent and defaults to `250` here.

## Routes

- `GET /fast` answers 200 at once.
- `GET /slow` blocks the event loop for about 200 ms, then answers 200. This shows up as event loop
  lag in the dashboard and trips the alert.
- `GET /error` throws. The app calls `errorMiddleware` from `pharn-node-diagnostics/express` the way
  Express does: it records the error as `captureError` does and passes it on, and the app
  answers 500. The dashboard lists it under errors with origin `handled` and the trace id of the
  request's span. In an Express app you register it after your routes, and `requestMiddleware` before
  them:

  ```js
  import 'pharn-node-diagnostics/agent'; // first, so the agent is running
  import { errorMiddleware, requestMiddleware } from 'pharn-node-diagnostics/express';

  app.use(requestMiddleware);
  // ... your routes
  app.use(errorMiddleware);
  ```

  `requestMiddleware` adds the matched route's pattern to spans and errors. This app has no Express
  router, so its lines carry no `route`. See
  [`docs/API.md`](../../docs/API.md#pharn-node-diagnosticsexpress).

- Anything else answers 404.

## What you'll see

```text
[express-app] app listening on http://127.0.0.1:<port>
[express-app] dashboard listening on http://127.0.0.1:<port>
```

Open the dashboard address in a browser, then request the routes, for example
`curl http://127.0.0.1:3000/slow`. Each request appears as a span, and the windows and alerts update live.
The raw stream is at `/events` on the dashboard address (Server-Sent Events).

## Stop it

Press Ctrl-C or send SIGTERM. The example stops the app, drains the collector, closes the dashboard
and exits with code 0. On any failure it prints `[express-app] failed: ...` to stderr and exits with
code 1.
