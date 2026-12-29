# 0001 — The link to pharn.dev

> **Dropped.** The target was dropped on 2026-12-28 and the code was removed in 0.10.0 (CORE-1928). This
> record stays as history.

> **Status: built** (CORE-524). The link ships as `pharn-node-diagnostics/pharn` and `pharn-node-diagnostics serve`
> turns it on when `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` is set; its tests hold it to this record (listed under
> "Consequences"). Epic CORE-488: Pharn Node Diagnostics reports a production error with its frames and the commit.

## Decision

The link to pharn.dev is **off by default**, lives in a **separate entry point** of this package and
sends **error locations only**.

1. **Off by default, on with one setting.** Nothing is sent until a key from pharn.dev is set. The
   key alone turns the link on. The address defaults to pharn.dev and can be overridden, for tests.
   With no key, no code path opens a connection; a test that comes with the exporter (CORE-524)
   proves it.
   Amended (CORE-1128): the key alone starts no OTLP export; `pharn-node-diagnostics serve --otlp-observatory` (or
   `PHARN_NODE_DIAGNOSTICS_OBSERVATORY=1`) with the key does.
   Amended (CORE-1126): the entry `pharn-node-diagnostics/observatory` is on with the same setting. Without
   a key it starts no worker thread and opens no connection.
2. **No telemetry of any kind.** Pharn Node Diagnostics never reports its own usage or installs to anyone.
   The link carries the user's errors and counts to the user's own workspace, and nothing else.
   Amended (CORE-1129): a version 2 body names the client and version that built it (`sdk`), so the
   receiver can tell which client sent it. It goes only with those errors and counts, and only once a
   key is set.
   Amended (CORE-1131): the `user-agent` of every OTLP and pharn.dev request names the Pharn Node Diagnostics and
   Node.js versions. Such a request is made only when you configured it.
3. **What may be sent** is the allow-list below; everything else is never sent.
4. **One package, a separate entry point.** The link ships in this package as an entry point that is
   loaded only when it is imported or configured, not as a second package. The agent entry
   (`pharn-node-diagnostics/agent`) keeps importing Node core only and holds no code that opens a
   connection; a test on the built files proves that.
5. **One payload, two places to send it from:** a collector listener for `pharn-node-diagnostics serve`, and inside
   the application's process for platforms with no pipe. Both use one payload builder and one
   allow-list. Which one serverless needs is answered by spike CORE-525: the in-process one,
   built as `reportNextError` (CORE-548) for Next.js `onRequestError`, which hands its request to
   the platform's `waitUntil`.
   Amended (CORE-1126): a server needs no pipe either. `pharn-node-diagnostics/observatory` runs the
   collector and the same listener in a worker thread of the application's process.
6. **The README's first screen does not change.** No account is needed, and none is used unless you
   add a key. The README says nothing about the link until it exists.

## Sent, per error

- The class name.
- The error code, when the error has one (letters, digits and `_` only).
- The origin: one of `uncaught`, `rejection`, `handled`.
- The frames: repository-relative path, line, column, function name, and whether the frame is
  application code. Clarified when built (CORE-524): a frame that is not application code is sent
  with its function name only, no path, line or column; an application frame also says when no
  source map mapped it (`unmapped`), so the receiver does not match a built line against the source.
  The signature's own weakness flags are not sent.
- The commit sha.
- The signature the errors are grouped by (`docs/API.md`, "Error signature"), which is computed
  from the class and frames above and carries nothing else.
- A count, first seen, last seen.
- The runtime's name and version. Version 1 sends the sender's own version. Version 2 sends the
  app's, from the agent's header line under `pharn-node-diagnostics serve`, and leaves it out when no header line
  named one.

Per request, in version 2 only: `sdk` (`pharn-node-diagnostics` and its version) and `batchId`, 32 random hex
characters made for that body and derived from nothing, the same on every attempt to send it.

From phase 3 also, per commit: the number of requests served and the number the agent could not
count, both as counts. Built (CORE-527) as the payload's optional `traffic` list: per commit,
`requests`, `dropped` and `lowerBound: true` when `dropped` is above 0; no path, method or status.
Built for the in-process reporter too (CORE-1140): `countRequest` counts the requests of a
serverless instance, sent in the same field.

The `user-agent` header of each request names the Pharn Node Diagnostics and Node.js versions and nothing else
(CORE-1131).

## Never sent

- The error message. Amended (CORE-1136): never in the `production-errors` body. A redacted message
  leaves only on the content path, to an address the operator names, and only with
  `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` on under `pharn-node-diagnostics serve`, or from a `createPharnContentExporter` created in
  code, which does not read that switch ([`0003`](./0003-OBSERVATORY-CLIENT.md), item 5).
- The raw stack text.
- Variable values.
- The request path or query (spans keep the path raw, `src/agent/http-tracing.ts`).
- Headers, bodies, cookies.
- User or session ids, IP addresses, host names.
- Environment variables. Clarified (CORE-1132): the commit is read from the variables the README
  names. An OTLP request to pharn.dev (decision 0003) also carries `service.name`, read from
  `OTEL_SERVICE_NAME` or `OTEL_RESOURCE_ATTRIBUTES` when it is not given in code, and
  `service.version`, read from the latter and left out when it looks like a random token and is not
  a commit. Besides these and the revision, no attribute of that list is sent, nor any other
  variable but Pharn Node Diagnostics' own `PHARN_NODE_DIAGNOSTICS_*` settings. The `production-errors` body carries neither the
  name nor the version.
- Absolute paths.
- Source code, source maps.
- An environment name: the key on pharn.dev says which environment it is for.

The allow-list limits which fields are sent, not what the application puts in them. Since CORE-1130 a
class name, code or function name that looks like a random token (20 or more letters and digits in a
row, digits in at least two places, that are not words and numbers such as
`Base64ToUtf8ConversionError`) is not sent; a short or word-like secret that the application itself
places there still is.

## Why one package, not two

A second package would leave one maintainer with two packages whose versions must match, for a
guarantee that a test on the built agent entry can give instead:
`src/release/agent-no-connection.integration.test.ts` reads every built agent file and fails on
`fetch(`, `undici`, `WebSocket`, `node:net`, `node:tls`, `node:dgram`, `node:http2` or
`node:child_process`. The agent does import `node:http` and `node:https`, for the `Server` class
(request tracing wraps its `emit`) and `OutgoingMessage` (backpressure probes wrap its `write`); the
test allows exactly those two names from them, so a `request`, `get` or `Agent` fails it. The link can
move to its own package later without changing the payload.

## Versions of the payload

A closed schema changes only by a new version, never by an added field, and the receiver accepts the
previous version for at least one minor release. `schemaVersion` in the body names the version; the
address does not change. `PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION` (or the `schemaVersion` option) picks 1 or 2.
Version 1 stays the default until an end-to-end check against the receiver. `traffic` (CORE-527) was
added to version 1 before this rule.

## Consequences

- [`THREAT-MODEL.md`](../THREAT-MODEL.md) row F3 covers the outbound path and its key.
- [`LIMITS.md`](../LIMITS.md) section 6 says what the link cannot tell.
- The body is [`schema/production-errors.v1.json`](../schema/production-errors.v1.json) or
  [`schema/production-errors.v2.json`](../schema/production-errors.v2.json), closed at every level.
  Both ship in the npm package. pharn-app (CORE-501) validates against a copy of version 1, and needs
  a copy of version 2 before it can accept one.
- The guarantees above are enforced by tests:
  - no key, no connection: `src/pharn/pharn-exporter.integration.test.ts` ("without a key"),
    `src/pharn/next-reporter.integration.test.ts` ("with no key configured"),
    `src/pharn/count-request.integration.test.ts` ("counts nothing and never calls fetch"),
    `src/cli/serve-pharn.integration.test.ts`, `src/cli/serve-pharn-e2e.integration.test.ts` and
    `src/observatory/observatory-no-key.integration.test.ts`;
  - the agent entry holds no connection code: `src/release/agent-no-connection.integration.test.ts`;
  - the allow-list, and a message, request path and local variable never sent:
    `src/pharn/pharn-payload.test.ts` and `src/cli/serve-pharn-e2e.integration.test.ts`;
  - version 2 beside an unchanged version 1, the `batchId` of a retry and the app's Node.js version:
    `src/pharn/pharn-payload-v2.integration.test.ts`;
  - secrets, emails, tokens and paths planted in requests and errors, class, code and function name
    included, never sent: `src/release/privacy-markers.integration.test.ts`;
  - a redacted message only with the switch, a key and an address, and the same `production-errors`
    bytes with and without it: `src/cli/serve-pharn-messages.integration.test.ts`; the redaction and
    the closed list of fields next to it: `src/pharn/redact-message.test.ts` and
    `src/pharn/content-exporter.integration.test.ts`;
  - HTTPS only, no redirect, the key in a header only: `src/pharn/pharn-sender.test.ts`;
  - the `user-agent` names the two versions and nothing else: `src/pharn/pharn-sender.test.ts` (the
    header is `USER_AGENT`), `src/otel/otlp-user-agent.test.ts` and
    `src/release/sdk-version.integration.test.ts` (what `USER_AGENT` holds).
