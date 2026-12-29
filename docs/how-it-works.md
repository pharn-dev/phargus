# How it works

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

1. **The agent** runs inside your app. It measures, and writes one JSON line per sample, request and error.
2. **The collector** reads those lines and adds them up in time windows. It raises the alerts.
3. **The dashboard** sends each window to your browser.

`pharn-node-diagnostics serve` is the collector and the dashboard in one command.

## What the agent measures

- **Event loop lag.** The delay beyond the 10 ms timer interval: min, max, mean, p50 and p99.
- **Memory.** `heapUsed`, `heapTotal`, `rss`, `external` and `arrayBuffers`.
- **Garbage collection.** The count, the total and the longest pause, and the count by kind.
- **Backpressure.** How often and how long writes stalled, grouped by the line of code that wrote. It covers
  files, sockets, TLS, HTTP requests and responses, and your own streams.
- **Requests.** Each request to a `node:http` or `node:https` server gets a trace id, with no change to your
  code. The method, the path without the query (its first 256 characters), the status and the time are recorded.
- **Requests your app sends** while it serves one. [More on these](./configuration.md#requests-your-app-sends).
- **Errors.** The class, the code, up to 32 frames and the request's trace id.
  [More on these](./frameworks.md).

On demand, the package also takes heap snapshots, samples allocations, and compares two snapshots in a Worker
Thread. See the [API reference](./API.md#pharn-node-diagnosticsanalyzer).

## What keeps it out of your app's way

- **No dependencies in your process.** The agent imports Node core and its own files only. An ESLint rule
  enforces it.
- **It never waits.** The output queue has a size limit. When the reader is slow, the oldest lines are dropped
  and counted. On Windows, where Node writes a stdout pipe synchronously, the agent writes the pipe from a
  thread pool, so a stalled reader holds one pool thread.
- **A bad setting does not stop your app.** The agent prints one line on stderr and turns itself off. The code
  it wrapped then passes every call straight through.
- **No address of its own.** The package connects only where you point it: an OpenTelemetry endpoint, or the URL
  of a webhook alert.

## How each claim is checked

| Claim                                     | The check behind it                                                                                   |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| The agent has no third-party dependencies | An ESLint rule limits `src/agent` to `node:` builtins and its own files                               |
| Every module loads as ESM and as CommonJS | `npm run check:exports` loads each one both ways                                                      |
| The published package is what we intend   | `npm run check:package` checks its contents, source maps and Node version                             |
| The overhead is measured                  | A [benchmark and a soak test](../bench/README.md) run every night. They warn, and never block a merge |
| No secrets in the repository              | gitleaks on every push, plus CodeQL                                                                   |

## Compared with other tools

|                            | How it runs                             | What else you need | Where you look              |
| -------------------------- | --------------------------------------- | ------------------ | --------------------------- |
| [clinic.js][clinic]        | starts your app for one capture         | nothing            | a report, after the capture |
| [OpenTelemetry][otel]      | in your process, for as long as it runs | a backend          | in that backend             |
| Hosted APMs                | in your process, for as long as it runs | an account         | in the vendor's UI          |
| **Pharn Node Diagnostics** | in your process, for as long as it runs | nothing            | live, in your browser       |

You can start each of them without changing your code. The clinic.js README says that the project is not actively
maintained (read on 2026-12-29).

The package has eleven modules. [`ARCHITECTURE.md`](../ARCHITECTURE.md) says what each one does and who may
import what, and [`FEATURES.md`](../FEATURES.md) lists the full scope.

[clinic]: https://github.com/clinicjs/node-clinic
[otel]: https://github.com/open-telemetry/opentelemetry-js-contrib/tree/main/packages/auto-instrumentations-node
