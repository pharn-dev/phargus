# Quick start

You need Node.js 22.18 or newer.

## Install it

The package is not on npm yet. Version 0.0.0 there is an empty placeholder, and nothing on this page works with it.
Until the first release, build the package from source:

```bash
git clone https://github.com/pharn-dev/pharn-node-diagnostics.git
cd pharn-node-diagnostics
npm ci
npm pack
```

`npm pack` builds the package and writes `pharn-node-diagnostics-<version>.tgz`. Install that file in your app:

```bash
npm install ../pharn-node-diagnostics/pharn-node-diagnostics-<version>.tgz
```

`npm install` with the repository's Git address does not work: it installs the package without its built files.

## See your app in the dashboard

Start your app with the agent and pipe its output into `serve`:

```bash
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve
```

`serve` prints the address:

```text
pharn-node-diagnostics: dashboard at http://127.0.0.1:7070
```

Open it and send your app a few requests. [Reading the dashboard](./dashboard.md) explains the cards.

Your app's own output still reaches the terminal. When the app exits, the dashboard keeps showing what it
collected until you press Ctrl-C.

## Other ways to load the agent

For a CommonJS app, use `--require`:

```bash
node --require pharn-node-diagnostics/agent app.js | npx pharn-node-diagnostics serve
```

Or load the agent in code, before everything else:

```js
// CommonJS
require('pharn-node-diagnostics/agent');

// ESM
import 'pharn-node-diagnostics/agent';
```

## What the agent does to your app

- It writes one line per second (about 450 bytes) to your app's stdout, and one line per request.
- It starts no server and opens no connection. `serve` runs in a process of its own.
- It never waits for the reader. When the reader is slow, it drops the oldest lines and counts them.

[Tracing requests costs CPU](./production.md#what-it-costs).

## Record now, look later

Write the output to a file, then open the file:

```bash
node --import pharn-node-diagnostics/agent app.mjs > capture.ndjson
npx pharn-node-diagnostics serve capture.ndjson
```

## The request list stays empty

With `node:cluster` or forked children, every process inherits the agent and the pipe. The dashboard lists
the errors of all of them, but follows one process for everything else. If that process serves no HTTP, as a
cluster primary does, the request list stays empty while your app serves requests.
[The limits page](./LIMITS.md#2-in-process-so-shared-fate) has the details.
