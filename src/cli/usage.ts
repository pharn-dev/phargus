import { DEFAULT_OBSERVATORY_URL } from './otlp-options.js';

/**
 * The `--help` text. Flag defaults here mirror the constants in `args.ts` and `serve.ts`; the
 * observatory address is the constant itself.
 */
export const USAGE = `pharn-node-diagnostics: a live dashboard for the NDJSON the Pharn Node Diagnostics agent writes.

Usage:
  pharn-node-diagnostics serve [options] [file|-]
  pharn-node-diagnostics --help
  pharn-node-diagnostics --version

Quick start (two commands, nothing else to install):
  node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve
  open the dashboard URL that pharn-node-diagnostics prints on stderr

Reads agent NDJSON from stdin (or "-"), or replays a file, aggregates it into windows and
serves the dashboard and its /events stream. The server keeps running after the input
ends; stop it with Ctrl-C.

Passthrough: when the input is stdin, every line that is not agent data (plain text and
JSON log lines) is written to stdout in input order, so the app's own output is not lost.
Agent lines, lines over --max-line-bytes and malformed agent records are not echoed. A file
input is never echoed. Past 1 MiB waiting to be written, lines are dropped and counted; a
closed stdout stops the passthrough with one stderr line.

Deopts: with node --trace-deopt, the bailout lines V8 prints to the same stdout are counted
into windows, and the dashboard lists the functions. Nothing to turn on here.

Options:
  --port <n>             Port to listen on, 0 to 65535 (default: 7070; 0 picks a free port)
  --host <address>       Address to bind (default: 127.0.0.1). A non-loopback host needs a token.
  --token <value>        Require this token (Authorization: Bearer, or open
                         /login#token=<token> once). Non-loopback hosts need at least
                         16 characters (for example: openssl rand -hex 16). Prefer
                         PHARN_NODE_DIAGNOSTICS_TOKEN: a flag shows up in the process list.
  --allowed-host <host>  Also answer requests whose Host header names <host> (repeatable).
                         A bare name matches any port; host:port matches exactly. Use it
                         when the browser reaches the dashboard by another name or IP, for
                         example --host 0.0.0.0 in a container. It does not replace the token.
  --window-ms <n>        Aggregation window in milliseconds (default: 1000)
  --max-line-bytes <n>   Longest accepted input line in bytes (default: 1048576)
  --no-passthrough       Do not write the app's own lines to stdout
  --alert <rule>         Raise an alert when a window matches <rule> (repeatable):
                         <metric><op><threshold>[:<windows>]. <op> is > or >=. The
                         threshold is an integer in the metric's unit (nanoseconds, bytes
                         or a count), or with ms or s (time metrics) or MiB or GiB (memory
                         metrics). :<windows> needs that many windows in a row (default 1).
                         Each rule prints a stderr line when it fires and when it resolves.
                         Examples: --alert 'eventLoop.p99>50ms:3'
                                   --alert 'memory.rssLast>=512MiB'
  --rules <file>         Run your own rules over the closed windows, up to the newest 300
                         (repeatable). A .js file is the body of a function that gets
                         "windows" and returns findings, an array of { windowStart, message };
                         its id is the file name. A .json file sets up bundled rules:
                         {"pharn-node-diagnostics/event-loop-lag":
                         {"thresholdNs":50000000,"windows":3}}.
                         New findings raise an alert, on stderr and on the dashboard. A rule
                         that fails 3 times in a row is turned off until a restart. Rules run
                         in a sandbox that needs: npm install isolated-vm
  --repo-root <dir>      Map each error frame through the source maps next to the built
                         code, and name its file relative to <dir> (the checkout of the
                         commit the app runs). Reads stay inside <dir>; a frame that
                         cannot be mapped keeps its built position and is marked unmapped.
  --repo-subdir <dir>    The app's folder in the repository, such as apps/web, when
                         --repo-root is that folder and not the repository root: it is put
                         before the path of every in-app frame. A bad value prints a
                         warning and is ignored. Without --repo-root it does nothing.
  --persist <file>       Append each closed window to <file> and restore the windows from it
                         on start, so a restart (a deploy) keeps the previous commit's
                         windows: the "new since this commit" alert and the runtime
                         regression report need them. At most 16 MiB; compaction keeps the
                         newest windows. Created with mode 0600 if missing. The dashboard can
                         load windows older than the ones it shows from <file>.
  --otlp-endpoint <url>  Send windows as metrics and requests as traces to an OpenTelemetry backend,
                         as OTLP/HTTP JSON (not gRPC). <url> is the base address, such as
                         http://localhost:4318; v1/metrics and v1/traces are added to it. The
                         headers in OTEL_EXPORTER_OTLP_HEADERS are sent to it. Request paths, the
                         host name and the pid are sent, unless a pharn.dev key is set
                         (PHARN_NODE_DIAGNOSTICS_PHARN_KEY or
                         PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY) or <url> is on pharn.dev.
  --otlp-observatory     Send them to pharn.dev instead, with PHARN_NODE_DIAGNOSTICS_PHARN_KEY:
                         metadata only, never a request path, the host name or the pid. Off by
                         default: the key alone does not turn it on. Not with --otlp-endpoint, which
                         is a usage error. It wins over OTEL_EXPORTER_OTLP_ENDPOINT, with a warning.
  -h, --help             Print this help and exit
  -v, --version          Print the version and exit

Environment:
  PHARN_NODE_DIAGNOSTICS_TOKEN
                         Token, used when --token is not given.
  PHARN_NODE_DIAGNOSTICS_REPO_ROOT
                         Repository root, used when --repo-root is not given.
  PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR
                         The app's folder in the repository, used when --repo-subdir is not given.
  PHARN_NODE_DIAGNOSTICS_PERSIST
                         Window file, used when --persist is not given.
  PHARN_NODE_DIAGNOSTICS_PHARN_KEY
                         A key from pharn.dev: turns on the optional link that sends error groups
                         (class, code, origin, frames, commit, counts; never messages) to your
                         pharn.dev workspace. Off when unset. Set --repo-root or
                         PHARN_NODE_DIAGNOSTICS_REPO_ROOT too: with neither, no frame has a file or
                         line, and serve warns at start.
  PHARN_NODE_DIAGNOSTICS_PHARN_URL
                         Intake address for the link (default https://pharn.dev/api/v1/errors);
                         https:, or http: to a loopback host.
  PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION
                         Version of the body the link sends: 1 (default) or 2, which adds a batch id
                         and the Pharn Node Diagnostics version and names the app's Node.js version
                         instead of this process's.
  PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES
                         1 or true also sends error messages, redacted in this process, to
                         PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: the first of each error group in
                         each 10 s window, as OTLP log records with the key. Off by default. Needs
                         PHARN_NODE_DIAGNOSTICS_PHARN_KEY, and an app run with
                         PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1. Redaction is best effort: names,
                         and secrets of plain letters with no label such as "password:", stay
                         (docs/LIMITS.md section 6).
  PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL
                         The full address for them, with no default; https:, or http: to a loopback
                         host, and not the address in PHARN_NODE_DIAGNOSTICS_PHARN_URL or its
                         default. Alone it does nothing.
  PHARN_NODE_DIAGNOSTICS_OBSERVATORY
                         1 or true does what --otlp-observatory does; 0 or false turns it off.
  PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL
                         Base address for it (default ${DEFAULT_OBSERVATORY_URL}); https:, or http:
                         to a loopback host.
  OTEL_EXPORTER_OTLP_ENDPOINT
                         Base address, used when --otlp-endpoint is not given; empty counts as
                         unset. The variables for one signal (_METRICS_ENDPOINT, _TRACES_ENDPOINT)
                         are not read.
  OTEL_EXPORTER_OTLP_HEADERS
                         Headers for the endpoint, also for one given with --otlp-endpoint:
                         name=value,name2=value2, with percent-encoded values. Never sent with
                         --otlp-observatory.
  PHARN_NODE_DIAGNOSTICS_DEBUG
                         Any non-empty value prints stack traces with errors.

The agent uses none of these variables, so the PHARN_NODE_DIAGNOSTICS_ ones can sit in an
environment shared with the monitored app. An OTEL_EXPORTER_OTLP_ENDPOINT set there for the app
makes pharn-node-diagnostics serve export too: give pharn-node-diagnostics serve an empty one
(OTEL_EXPORTER_OTLP_ENDPOINT=) to keep it off.

Exit codes:
  0  help, version, or a graceful shutdown on SIGINT/SIGTERM
  1  runtime error (unreadable input file, port in use, --repo-root not a directory,
     --persist not a file in an existing directory, failed shutdown)
  2  usage error (unknown flag, bad value or --alert rule, non-loopback host without a token, bad
     PHARN_NODE_DIAGNOSTICS_PHARN_KEY, PHARN_NODE_DIAGNOSTICS_PHARN_URL or
     PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION, a bad PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES,
     or one that is on without PHARN_NODE_DIAGNOSTICS_PHARN_KEY or a usable
     PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL, a bad OTLP endpoint, OTEL_EXPORTER_OTLP_HEADERS,
     PHARN_NODE_DIAGNOSTICS_OBSERVATORY or PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL,
     --otlp-observatory without PHARN_NODE_DIAGNOSTICS_PHARN_KEY or with --otlp-endpoint, a
     --rules file that cannot be used or isolated-vm not installed for it)

Diagnostics go to stderr. The counts: line names decoder.invalid (text lines),
decoder.oversized, decoder.foreign (JSON objects that are not agent records),
collector.ignored (agent-shaped records that could not be used), dashboard.droppedEvents
and passthrough.dropped (lines not echoed because 1 MiB was already waiting); with
--repo-root, collector.symbolizeFailed (errors kept with the frames the agent wrote); with
--persist, collector.persistDropped and collector.persistFailed (windows not written); with
--rules, collector.ruleFailed (failed rule runs) and collector.ruleSkippedWindows (windows no
run saw, because the rules were too slow, the last one was turned off, or serve was stopped
first); with PHARN_NODE_DIAGNOSTICS_PHARN_KEY, pharn.dropped (errors the pharn.dev link did not
deliver); with PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES on, pharn.messagesSent (redacted messages
in batches the endpoint accepted whole) and pharn.messagesDropped (messages not delivered);
with OTLP on, otlp.sent (windows and spans in batches the endpoint accepted whole) and
otlp.dropped (windows and spans not delivered, plus the spans or data points the endpoint
rejected in a batch it accepted in part).
Stdout carries --help, --version and the passed-through lines.
`;
