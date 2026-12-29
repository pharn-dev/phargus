# OpenTelemetry

Pharn Node Diagnostics can send its measurements to an OpenTelemetry backend, and it can run next to an
OpenTelemetry SDK. Both are optional.

## Send data to a backend

```bash
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --otlp-endpoint http://localhost:4318
```

Each window goes out as metrics and each request as a trace span, as OTLP/HTTP JSON.

- The address is the base: `v1/metrics` and `v1/traces` are added to it. A gRPC endpoint, usually port 4317, does not
  work.
- `OTEL_EXPORTER_OTLP_HEADERS` adds headers, as `name=value` pairs separated by commas, with percent-encoded values.
  `serve` never prints them. They also go to an address given with `--otlp-endpoint`, so empty the variable when they
  are meant for another backend.
- The backend gets request paths, the host name and the process id. To leave those out, create the exporter in
  your own code with [`profile: 'metadata'`](./API.md#pharn-node-diagnosticsotel)
  ([what each profile sends](#what-each-profile-sends)).
- A value that is not an `http:` or `https:` URL, such as `collector:4317`, or a header list that cannot be parsed
  stops `serve` with exit code 2.

### When the variable is already set

`OTEL_EXPORTER_OTLP_ENDPOINT` does the same as the flag, and the flag wins. It is a standard variable, so it may
already be set for your app. `serve` in the same environment then exports there too. To keep the export off, give
`serve` an empty one:

```bash
node --import pharn-node-diagnostics/agent app.mjs | OTEL_EXPORTER_OTLP_ENDPOINT= npx pharn-node-diagnostics serve
```

## Next to an OpenTelemetry SDK

When an OpenTelemetry tracer provider is registered in the process, before or after the agent starts, the agent
leaves request tracing to it. There is nothing to configure. The first time it skips a request, it prints one
warning on stderr.

**You keep** the samples, the alerts, the errors with their `route`, and the request counter. An error carries the
trace id of the active OpenTelemetry span, so you can look it up in your tracing backend.

**You lose** what is built from the agent's own request spans: the dashboard's request list, the time per route in the
[commit comparison](./LIMITS.md#9-a-regression-tied-to-a-commit), the traces that `serve --otlp-endpoint` and
`createOtlpTraceExporter` export, and the `traceparent` header, which the SDK sends itself.

### Write the agent's spans too

Set `PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1` (`spansWithOtel` in the config file) when the registered provider does
not trace your HTTP server, for example an SDK with manual spans only, or an error tracker built on OpenTelemetry.

- When both trace a request and both export to one backend, the backend gets it twice, under the same `service.name`
  when `OTEL_SERVICE_NAME` is set for both.
- The two share a trace id only when the request came with a `traceparent`, or when an error was reported,
  `currentTraceId()` was called or the app sent an HTTP request while it ran.
- `PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS` still has no effect.

[What the agent cannot detect](./LIMITS.md#3-what-the-data-can-and-cannot-tell-you) is on the limits page.

## Metrics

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

## What each profile sends

Both exporters take `profile: 'default'` (the default) or `profile: 'metadata'`:

| Sent                                              | `default`                                             | `metadata`                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Span name                                         | method and path                                       | the method, then `http.route` when it is sent                                                        |
| `http.request.method`                             | yes                                                   | yes; anything that is not an HTTP method is `_OTHER`, in a span `HTTP`                               |
| `url.path` (the raw path, first 256 characters)   | yes                                                   | no                                                                                                   |
| `server.address` (the host a request was sent to) | only with `PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1` | no                                                                                                   |
| `http.route` (`/users/:id`)                       | no                                                    | when the span has one ([framework integrations](./frameworks.md)) that does not look private (below) |
| Span ids, start, end, status                      | yes                                                   | yes                                                                                                  |
| `service.name`, commit (`vcs.ref.head.revision`)  | yes                                                   | yes; a commit only when it is 7 to 40 hexadecimal characters                                         |
| `service.version`                                 | when set                                              | when set, unless it looks like a random token and is not a commit                                    |
| `service.instance.id` (metrics)                   | yes                                                   | yes; one you set goes as a hash of it, unless it is a UUID of version 4, 5, 7 or 8                   |
| `host.name`, `process.pid` (metrics)              | yes                                                   | no                                                                                                   |
| The metrics above                                 | yes                                                   | yes                                                                                                  |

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
are plain JSON, or gzipped with `compression: 'gzip'` on an exporter. For an exporter without the
option, such as those of `pharn-node-diagnostics serve`, `OTEL_EXPORTER_OTLP_COMPRESSION` (`gzip` or `none`)
decides.

The `metadata` profile leaves out a route template that is empty or holds whitespace, a control
character, an email address, a query (`?name=value`), a UUID, 9 or more digits in a row, or a run that
looks like a random token (a route declared as `'/webhook/' + secret`). The span is then named by its
method alone. This is a heuristic: a short or word-like secret in a route is sent.
