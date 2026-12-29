# 0003 — Pharn Node Diagnostics is the Node.js client of pharn-observatory

> **Dropped.** The target was dropped on 2026-12-28 and the code was removed in 0.10.0 (CORE-1928). This
> record stays as history.

> **Status: decided, partly built** (CORE-1125, 2026-12-14; epic OB4 CORE-858). The owner confirmed it
> on 2026-12-14. pharn-observatory is the pharn.dev product that watches production around each pull
> request (pharn-app `docs/product/DECISIONS.md`, 2026-12-14, D7). The tasks that build it on this
> side are CORE-1126 to CORE-1138 in the Linear project `phargus`; the analysis behind them is
> "Phargus: what it is on main today" (2026-12-14).

## Decision

Pharn Node Diagnostics is the Node.js client of pharn-observatory, and it stays **one package**.

1. **The agent does not change its promise.** `pharn-node-diagnostics/agent` keeps importing Node core
   only and holds no code that opens a connection. The test on the built agent stays
   (`src/release/agent-no-connection.integration.test.ts`). It is a regression test, not a proof: it
   reads the built files lexically, so indirect access can pass it (CORE-1143 bans `child_process` too).
2. **The observatory path is an opt-in entry point.** Network code lives in entry points the app
   loads only when it asks for them, as `pharn-node-diagnostics/pharn` does today (decision 0001). A new
   in-process entry runs the collector and the exporters inside the app's process, off the request
   path, so a server needs no second process. Built (CORE-1126) as `pharn-node-diagnostics/observatory`: the
   collector and the error exporter run in one worker thread for the life of the process, and
   `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` alone turns it on. It sends no OTLP. The OTLP path is
   built for `pharn-node-diagnostics serve` (CORE-1128): `--otlp-observatory` with the key. The address it sends to
   (`DEFAULT_OBSERVATORY_URL` in `src/cli/otlp-options.ts`) is provisional until the intake exists
   (CORE-873), and `PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL` overrides it. The key alone does not turn OTLP on; a later
   task (CORE-892) may change that.
3. **Off until a key is set.** Nothing is sent without a pharn.dev ingest key. No account is needed
   for anything else, and the README's first screen does not change.
4. **Tier M by default.** What leaves the process by default is metadata only: the error groups of
   `docs/schema/production-errors.v1.json` and its later versions, and counts. The never-sent list
   of decision 0001 holds for every exporter that points at pharn.dev, OTLP included. Built
   for OTLP (CORE-1130) as the exporters' `metadata` profile, which a pharn.dev key forces, whether it
   is in the environment or passed in code. The one exception to the never-sent list is item 5's error
   message.
5. **Tier C only with the project's opt-in.** Logs, trace content and error messages are sent only
   when the project has opted in for that signal on pharn.dev, redacted in the process first.
   Pharn Node Diagnostics reads the opt-in from pharn.dev and fails closed: unknown means tier M only
   (CORE-1137). Partly built (CORE-1136): `pharn-node-diagnostics serve` sends redacted error messages with
   `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` on, the key, and an address in `PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL`. In code,
   `createPharnContentExporter` sends them too; creating it is the opt-in, and it does not read the
   switch. Until CORE-1137 these local choices alone decide, and the address has no default.
6. **The error contract stays here.** `docs/schema/` is the source of the closed error shape; the
   observatory's other clients produce the same shape, and pharn-app vendors a byte-equal copy. A
   closed schema changes only by a new version, and the receiver accepts the previous version for at
   least one minor release. Built (CORE-1129) as version 2 beside version 1, which stays the
   default.
7. **The local tool stays local.** The collector, dashboard, analyzer, plugin runner and
   `pharn-node-diagnostics serve` stay open source and work with no account. They are a developer tool, not part of
   the hosted product.
8. **Pharn Node Diagnostics starts nothing.** As in decision 0002, pharn.dev decides what an error leads to.
   Pharn Node Diagnostics is a keyed source, so its errors may start a fix run under pharn.dev's rules.

## Alternatives

| Option                                                                                 | For                                                        | Against                                                                                                               |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **One package, opt-in entry points (chosen)**                                          | One version to keep; the no-connection test already exists | The package name says Pharn Node Diagnostics, not observatory                                                         |
| A second package (for example `@pharn-dev/observatory-node`) on Pharn Node Diagnostics | A product name on npm                                      | Two versions that must match, for a property a regression test already checks; decision 0001 rejected it for the link |

Where the observatory's SDKs live under pharn-dev, and whether this package is renamed, is decided
separately (CORE-1113). This decision does not depend on the answer.

## Support policy until 1.0

- The payload, the `PHARN_NODE_DIAGNOSTICS_*` variables and the `exports` subpaths follow semver. A removal or a
  breaking change comes with a deprecation note in `CHANGELOG.md` at least one minor release before.
- The Node.js floor stays `engines.node` (22.18.0 today).

## Consequences

- `FEATURES.md` "Out of scope" means a hosted backend that Pharn Node Diagnostics **requires**. An optional link to
  pharn.dev, off without a key, is in scope.
- The tasks named above build this record. Until they ship, the observatory link is what
  decision 0001 describes.
- [`THREAT-MODEL.md`](../THREAT-MODEL.md) gets a row for each new outbound path when it is built.
