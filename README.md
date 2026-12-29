<p align="center">
  <img src="./docs/assets/pharn-node-diagnostics-logo.svg" alt="Pharn Node Diagnostics" width="96">
</p>

<h1 align="center">Pharn Node Diagnostics</h1>

<p align="center"><strong>Runtime diagnostics for Node.js.</strong></p>

<p align="center">
  <a href="https://github.com/pharn-dev/pharn-node-diagnostics/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/pharn-dev/pharn-node-diagnostics/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://www.npmjs.com/package/pharn-node-diagnostics"><img alt="npm" src="https://img.shields.io/npm/v/pharn-node-diagnostics?label=npm"></a>
  <a href="./LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache--2.0-green"></a>
</p>

![The dashboard next to a running app: a request blocks the event loop for 200 ms, the lag card jumps, an alert fires, and the request list shows the request that was running.](./docs/assets/dashboard.gif)

<p align="center"><sub>The real dashboard on an <a href="./examples/express-app">example app</a> that blocks on purpose. The alert is set with <code>--alert 'eventLoop.max&gt;50ms'</code>.</sub></p>

Your app got slower after the last release and the logs don't say why. Start it with one extra flag, and
a local dashboard shows event loop lag, memory, garbage collection and recent requests.

## Start

It is not on npm yet: version 0.0.0 there is an empty placeholder.
[Install it from source](./docs/quick-start.md#install-it), then start your app with it:

```bash
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve
```

Open `http://127.0.0.1:7070`.

## Good to know

- The code added to your process has zero dependencies.
- No account. It connects only to an address you give it, such as an OpenTelemetry endpoint.
- Request tracing costs CPU. [The measured numbers](./docs/LIMITS.md#1-cost-and-overhead) are in the docs.

Needs Node.js 22.18 or newer.

[Documentation](./docs/README.md) · [Use it with a coding agent](./docs/agent-skills.md) ·
[Limits](./docs/LIMITS.md) · [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md)
