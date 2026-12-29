# The `serve` command

`pharn-node-diagnostics serve` reads the agent's output and shows it in the dashboard.

```text
pharn-node-diagnostics serve [options] [file|-]
```

## Options

| Option                  | Default     | Meaning                                                                                                                                     |
| ----------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `--port <n>`            | `7070`      | Port to listen on, `0` to `65535`. `0` picks a free port.                                                                                   |
| `--host <address>`      | `127.0.0.1` | Address to bind. A non-loopback host needs a token.                                                                                         |
| `--token <value>`       | none        | Require a token. Non-loopback hosts need at least 16 characters. Prefer `PHARN_NODE_DIAGNOSTICS_TOKEN`: a flag shows in the process list.   |
| `--allowed-host <host>` | none        | Also answer this `Host` name. Repeatable; `host:port` matches exactly.                                                                      |
| `--window-ms <n>`       | `1000`      | Aggregation window in milliseconds.                                                                                                         |
| `--max-line-bytes <n>`  | `1048576`   | Longest accepted input line in bytes.                                                                                                       |
| `--no-passthrough`      |             | Do not copy the app's own lines to stdout.                                                                                                  |
| `--alert <rule>`        | none        | Raise an alert: `<metric><op><threshold>[:<windows>]`, for example `eventLoop.p99>50ms:3`. Repeatable.                                      |
| `--rules <file>`        | none        | Run your own rules on the closed windows and raise their findings as alerts. Needs `isolated-vm`. Repeatable.                               |
| `--repo-root <dir>`     | none        | Map error frames through source maps and name them relative to `<dir>`. Or set `PHARN_NODE_DIAGNOSTICS_REPO_ROOT`.                          |
| `--repo-subdir <dir>`   | none        | The app's folder in the repository (`apps/web`), put before every in-app frame path. Or set `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR`.           |
| `--persist <file>`      | none        | Keep recent windows in `<file>` and restore them on start, so a restart keeps the previous commit. Or set `PHARN_NODE_DIAGNOSTICS_PERSIST`. |
| `--otlp-endpoint <url>` | none        | Send windows and spans to an OpenTelemetry backend at this base address. Or set `OTEL_EXPORTER_OTLP_ENDPOINT`.                              |
| `-h`, `--help`          |             | Print the usage text.                                                                                                                       |
| `-v`, `--version`       |             | Print the version.                                                                                                                          |

`--host`, `--token` and `--allowed-host` are explained under
[who can open the dashboard](./production.md#who-can-open-the-dashboard), `--alert` and `--rules` under
[alerts and your own rules](./alerts.md), and `--otlp-endpoint` under [OpenTelemetry](./opentelemetry.md).

The variables in this table belong to `serve`. The agent ignores them, so they can sit in an environment that
`serve` shares with your app.

## Input

`serve` reads stdin. Give it a file to replay a recording:

```bash
npx pharn-node-diagnostics serve capture.ndjson
```

It keeps running after the input ends, and shows what it collected until you stop it.

## Your app's own output

Your app may log to the same stdout. Every line that is not agent data is written to `serve`'s stdout, in order.
`--no-passthrough` turns that off, and it is always off for a file.

- Agent lines, malformed agent lines and lines longer than `--max-line-bytes` are not copied.
- When more than 1 MiB waits for a slow or stuck reader, further lines are dropped and counted. On Windows a stuck
  reader blocks the process ([limits](./LIMITS.md)).
- When stdout closes, the copying stops with one line on stderr, and the server keeps running.

## Source files in error frames

A bundled app reports errors at positions such as `dist/server.js:1:48211`. With `--repo-root`, `serve` reads the
source map next to the built file and names the source file and line:

```bash
node --import pharn-node-diagnostics/agent dist/server.js | npx pharn-node-diagnostics serve --repo-root .
```

`--repo-root` is the checkout of the commit that runs. The source maps must be deployed next to the code.

- A mapped frame has the source `file`, `line` and `column`, `inApp`, and a `path` relative to the repository.
- A frame that cannot be mapped keeps its built position and is marked `unmapped`. The reasons are no map, a
  malformed map, a map over 32 MiB, or a source outside the directory.
- Frames of dependencies, of files outside the directory and of Node itself are `inApp: false` and have no `path`.
- Nothing outside the directory is read.
- A `--repo-root` that is not a directory exits with code 1.

[More on what mapping needs](./LIMITS.md#3-what-the-data-can-and-cannot-tell-you), and
[Next.js standalone servers](./LIMITS.md#7-source-maps-of-a-nextjs-standalone-server).

### An app in a monorepo

When `--repo-root` is the app's folder and not the root of the repository, name that folder with `--repo-subdir`.
`app/page.tsx` then becomes `apps/web/app/page.tsx`:

```bash
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --repo-root . --repo-subdir apps/web
```

- It needs `--repo-root`. Leave it out when that is already the root of the repository, or the folder appears twice.
- A value that starts with `/`, has a `..`, is over 200 characters, or has a character other than letters, digits and
  `_ . + ( ) [ ] ~ -` in a folder name (which may start with `@`) gives one warning, and the paths stay as they were.
- Setting it changes how errors are grouped, so errors with a frame in your app form new groups once.

## Keep windows across restarts

```bash
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --persist /var/lib/pharn-node-diagnostics/windows.ndjson
```

Without `--persist`, the windows live in memory. A `serve` that restarts with each deploy then has no earlier commit,
so it cannot say which errors are new since that commit or what got slower.

- The file holds at most 16 MiB and keeps the newest windows. It is created with mode `0600`, and its directory must
  exist.
- A disk failure is counted and warned about. It stops nothing.
- The dashboard's **Load older windows** button reads from this file.

## Deoptimized functions

```bash
node --trace-deopt --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve
```

The dashboard then lists the functions that V8 stopped running as optimized code, with a count and the latest reason.

- Put the flag on the command line. `NODE_OPTIONS` refuses it.
- The agent must write to stdout, where V8 prints.
- Use it to investigate, not all the time: V8's lines can break agent lines, which are then lost
  ([limits](./LIMITS.md#3-what-the-data-can-and-cannot-tell-you)).

## Messages on stderr

`serve` prints the dashboard's address, a line when the input ends, and a `counts:` line when the input ends and again
at exit. Errors print without a stack. `PHARN_NODE_DIAGNOSTICS_DEBUG=1` adds it.

| Count                                                 | What it counts                                                                                |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `decoder.invalid`                                     | Lines that are text                                                                           |
| `decoder.oversized`                                   | Lines longer than `--max-line-bytes`                                                          |
| `decoder.foreign`                                     | JSON objects that are not agent records, such as JSON log lines                               |
| `collector.ignored`                                   | Agent records it could not use                                                                |
| `dashboard.droppedEvents`                             | Updates not sent to a browser that read too slowly                                            |
| `passthrough.dropped`                                 | Your app's lines that were not copied, because 1 MiB was already waiting                      |
| `agent.droppedSamples`, `agent.droppedSpans`          | What the agent itself dropped, from the latest window                                         |
| `collector.symbolizeFailed`                           | With `--repo-root`: errors kept with their built positions, because mapping failed            |
| `collector.persistDropped`, `collector.persistFailed` | With `--persist`: windows not written to the file                                             |
| `collector.ruleFailed`                                | With `--rules`: runs that failed                                                              |
| `collector.ruleSkippedWindows`                        | With `--rules`: windows no run saw                                                            |
| `otlp.sent`, `otlp.dropped`                           | With an OpenTelemetry endpoint: windows and spans that were accepted, and those that were not |

## Exit codes

| Code | Meaning                                                                                                                                            |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Help, version, or stopped with `SIGINT` or `SIGTERM`                                                                                               |
| `1`  | A runtime error: an unreadable file, a port in use, a `--repo-root` or `--persist` path that does not work, or a shutdown that took over 5 seconds |
| `2`  | A usage error: an unknown flag, a bad value, another host without a token, a `--rules` file that cannot be used, or a bad OpenTelemetry setting    |
