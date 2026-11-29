# 0001 — The link to pharn.dev

> **Status: decided, not built.** Nothing in this package sends anything to pharn.dev today. This
> record fixes what the link may and may not do before the exporter is written (CORE-524); the
> exporter's tests hold it to this record. Epic CORE-488: Phargus reports a production error with
> its frames and the commit.

## Decision

The link to pharn.dev is **off by default**, lives in a **separate entry point** of this package and
sends **error locations only**.

1. **Off by default, on with one setting.** Nothing is sent until a key from pharn.dev is set. The
   key alone turns the link on. The address defaults to pharn.dev and can be overridden, for tests.
   With no key, no code path opens a connection; a test that comes with the exporter (CORE-524)
   proves it.
2. **No telemetry of any kind.** Phargus never reports its own usage, version or installs to anyone.
   The link carries the user's errors to the user's own workspace, and nothing else.
3. **What may be sent** is the allow-list below; everything else is never sent.
4. **One package, a separate entry point.** The link ships in this package as an entry point that is
   loaded only when it is imported or configured, not as a second package. The agent entry
   (`@pharn-dev/phargus/agent`) keeps importing Node core only and holds no code that opens a
   connection; a test on the built files proves that.
5. **One payload, two places to send it from:** a collector listener for `phargus serve`, and inside
   the application's process for platforms with no pipe. Both use one payload builder and one
   allow-list. Which one serverless needs is answered by spike CORE-525.
6. **The README's first screen does not change.** No account is needed, and none is used unless you
   add a key. The README says nothing about the link until it exists.

## Sent, per error

- The class name.
- The error code, when the error has one (letters, digits and `_` only).
- The origin: one of `uncaught`, `rejection`, `handled`.
- The frames: repository-relative path, line, column, function name, and whether the frame is
  application code.
- The commit sha.
- A count, first seen, last seen.
- The runtime's name and version.

From phase 3 also, per commit: the number of requests served and the number the agent could not
count, both as counts.

## Never sent

- The error message.
- The raw stack text.
- Variable values.
- The request path or query (spans keep the path raw, `src/agent/http-tracing.ts`).
- Headers, bodies, cookies.
- User or session ids, IP addresses, host names.
- Environment variables.
- Absolute paths.
- Source code, source maps.
- An environment name: the key on pharn.dev says which environment it is for.

The allow-list limits which fields are sent, not what the application puts in them: a secret that
the application itself places in an error's class name, code or a function name is sent with it.

## Why one package, not two

A second package would leave one maintainer with two packages whose versions must match, for a
guarantee that a test on the built agent entry can give instead. That test does not exist yet: it
comes with the exporter (CORE-524), and the link does not ship without it. The link can move to its
own package later without changing the payload.

## Consequences

- [`THREAT-MODEL.md`](../THREAT-MODEL.md) row F3 covers the outbound path and its key.
- [`LIMITS.md`](../LIMITS.md) section 6 says what the link cannot tell.
- The exporter (CORE-524) ships with the no-key test, the allow-list test on the payload builder
  and the built-files test on the agent entry; until then the guarantees above are design, not
  enforced code.
