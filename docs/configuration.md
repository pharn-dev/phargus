# Configuration

These settings belong to the agent, the part inside your app. Set them as environment variables or in a config
file. The options of `serve` are on [their own page](./serve.md#options).

| Variable                                   | Default    | Meaning                                                                                                         |
| ------------------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------------- |
| `PHARN_NODE_DIAGNOSTICS_OUTPUT`            | `stdout`   | `stdout`, `none` (agent off), or a file path                                                                    |
| `PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES`  | `67108864` | size limit of a file output (64 MiB), `0` for none ([below](#writing-to-a-file))                                |
| `PHARN_NODE_DIAGNOSTICS_INTERVAL_MS`       | `1000`     | sampling interval                                                                                               |
| `PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND`       | `1024`     | lines held per output queue before the oldest are dropped                                                       |
| `PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER`       | `1024`     | spans kept per interval, 0 to 65536; `0` [turns request tracing off](#turning-tracing-off)                      |
| `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES`    | `false`    | `true` or `1` adds the error's message to `error` lines (off: a message can hold user data)                     |
| `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL`   | `false`    | `true` or `1` writes spans [next to an OpenTelemetry SDK](./opentelemetry.md#next-to-an-opentelemetry-sdk) too  |
| `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS` | none       | the hosts whose requests from your app carry a `traceparent` header, or `*` ([below](#requests-your-app-sends)) |
| `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS`  | `false`    | `true` or `1` records the host and path of the requests your app sends (never the query)                        |
| `PHARN_NODE_DIAGNOSTICS_ENABLED`           | `true`     | `false` or `0` turns the agent off                                                                              |
| `PHARN_NODE_DIAGNOSTICS_CONFIG`            | none       | path to the one `.json` config file to load; skips the working-directory lookup                                 |
| `PHARN_NODE_DIAGNOSTICS_COMMIT`            | none       | the commit the process runs, 7 to 40 hexadecimal characters ([below](#the-commit-that-runs))                    |

- **An invalid value** turns the agent off, with one `[pharn-node-diagnostics] agent disabled: ...` line on stderr.
  Your app keeps running.
- **An unknown `PHARN_NODE_DIAGNOSTICS_*` variable** prints one warning with the valid names, and is ignored. The
  variables that `serve` reads (`_TOKEN`, `_REPO_ROOT`, `_REPO_SUBDIR`, `_DEBUG`) are ignored without a warning.

## The config file

The agent reads `pharn-node-diagnostics.config.json` in the working directory:

```json
{ "intervalMs": 500, "spanBuffer": 0 }
```

The keys are `output`, `outputMaxBytes`, `intervalMs`, `queueBound`, `spanBuffer`, `errorMessages`,
`spansWithOtel`, `traceparentHosts`, `outboundTargets` and `enabled`.

- The file is JSON and is never executed. A `pharn-node-diagnostics.config.js` is not read, and the agent warns
  about it once.
- `PHARN_NODE_DIAGNOSTICS_CONFIG` names another file. The one in the working directory is then not read. A problem
  with the named file, such as an extension other than `.json`, turns the agent off.
- Turn the agent off with a variable when you can: `PHARN_NODE_DIAGNOSTICS_ENABLED=false` or
  `PHARN_NODE_DIAGNOSTICS_OUTPUT=none` applies before anything is patched. In a file, `enabled: false`,
  `output: "none"` and `spanBuffer: 0` apply only once the file is read, and tracing is on until then.

## Writing to a file

With `PHARN_NODE_DIAGNOSTICS_OUTPUT` set to a path, the agent writes there and not to stdout. Before a line would
take the file past `PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES`, the agent renames it to `<file>.1`, replaces an older
`.1`, and goes on in a new file with mode `0600`. At most twice the limit is on disk, and no line is split. If the
rename fails, the agent turns itself off.

## Turning tracing off

`PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0` drops request tracing and its CPU cost per request. Nothing wraps
`http.Server`, no request line is written, and `currentTraceId()` returns `undefined` unless an OpenTelemetry span
is active. The samples, the backpressure figures and the request counter stay.

Any other value limits the request lines written per interval. The rest are counted in `dropped.spans`. A smaller
buffer also shortens the work the agent does at each interval under load
([the numbers](./LIMITS.md#1-cost-and-overhead)).

## The commit that runs

The agent can put the commit on every window, request and error. The dashboard shows it, and can
[compare two commits](./dashboard.md#compare-two-releases). The agent looks once, at start, and takes the first of
these that is set:

1. `PHARN_NODE_DIAGNOSTICS_COMMIT`
2. `vcs.ref.head.revision`, or its old name `vcs.repository.ref.revision`, in `OTEL_RESOURCE_ATTRIBUTES`
3. What your platform sets: `VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`, `RAILWAY_GIT_COMMIT_SHA`,
   `HEROKU_BUILD_COMMIT` or `HEROKU_SLUG_COMMIT` (Heroku needs dyno metadata on)

The agent never runs `git` and never reads `.git`. Without one of these, the dashboard says "commit unknown". Set it
in your deploy script:

```bash
PHARN_NODE_DIAGNOSTICS_COMMIT=$(git rev-parse HEAD)
```

- A commit is 7 to 40 hexadecimal characters. Anything else is ignored and counted, with one warning on stderr.
- A revision in `OTEL_RESOURCE_ATTRIBUTES` that is not a commit, such as `HEAD`, is passed over when a platform
  variable is set.
- An `OTEL_RESOURCE_ATTRIBUTES` that is not a valid list is ignored whole, with one warning.

The commit is on the header line, which each process writes before its first sample, request or handled error:

```json
{
  "type": "header",
  "pid": 4100,
  "nodeVersion": "22.18.0",
  "commit": "fa1eade47b73733d6312d5abfad33ce9e4068081"
}
```

An ignored value gives `"commitIgnored":1` in its place. In an OpenTelemetry export the commit is
`vcs.ref.head.revision`.

## Requests your app sends

While your app serves a request, each HTTP request it sends (`node:http`, `node:https`, `fetch`,
`undici`) gets a span of its own: `kind: 'client'`, the method, the status and the time to the response
headers. There is nothing to configure.

To follow a request into another of your services that runs Pharn Node Diagnostics, or any tracer that reads W3C
`traceparent`, name its host:

```bash
PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS=orders.internal,10.0.0.7 node --import pharn-node-diagnostics/agent app.mjs
```

Requests to those hosts then carry the trace id and the span's id, and both services report one trace.

- The list is empty by default, and then no request is changed.
- A host is an exact name, without a port, a path or a wildcard. An IPv6 address goes in brackets (`[fd00::7]`).
- `*` alone is every host, third parties included.
- A `traceparent` your app set is never replaced.

`PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1` also records the host and the path, without the query, of each request.
It is off by default, because they can name your customers and internal services. What is not covered is
in [`LIMITS.md`](./LIMITS.md#3-what-the-data-can-and-cannot-tell-you).
