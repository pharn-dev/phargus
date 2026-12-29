# Contributing to Pharn Node Diagnostics

Thanks for your interest in Pharn Node Diagnostics — _all-seeing runtime diagnostics for Node.js._

## Project shape

Pharn Node Diagnostics is a single npm package. Its eleven modules live under `src/` (`agent`, `collector`,
`analyzer`, `dashboard`, `plugin-runner`, `otel`, `express`, `fastify`, `hono`, `nestjs`, `nextjs`) and are
exposed as subpath exports such as `pharn-node-diagnostics/agent`. See `ARCHITECTURE.md` for how they fit together and `CLAUDE.md` for the hard rules.

## Getting set up

Pharn Node Diagnostics uses **npm**. Use the Node version in `.nvmrc` (22.18.0, the supported floor; `engines.node`
is `>=22.18.0`).

```bash
npm install
npm run build           # dual build into dist/: ESM (dist/esm) + CJS (dist/cjs)
npm run check:exports   # after build: every `exports` subpath loads via import and require
npm run check:package   # after build: tarball contents, source maps, and engines.node == .nvmrc
node scripts/pack-release.mjs /tmp/pharn-node-diagnostics-package
npm run check:install -- /tmp/pharn-node-diagnostics-package/pharn-node-diagnostics-<version>.tgz
npm run typecheck       # tsc --noEmit over every .ts/.mts file: src/, test/, scripts/check-package.mts, configs
npm test
npm run lint
npm run format:check
```

Run one module's tests with `npx vitest run src/<module>`. Commit
`package-lock.json` changes together with the `package.json` change that caused them.

Before committing:

```bash
npm run typecheck
npm test
npm run lint
npm run format        # or format:check in CI
```

## Dogfooding

Pharn Node Diagnostics watches itself: `npm run build && npm run dogfood` runs `examples/express-app`'s agent-instrumented
app piped into the real `pharn-node-diagnostics` CLI (the exact command in
[`examples/express-app/README.md`](examples/express-app/README.md#with-the-cli)), and prints the
dashboard URL on stderr. Open it, then hit `http://127.0.0.1:3000/slow` a few times to see event
loop lag show up live. Stop it with Ctrl-C.

## What CI checks

Every PR runs these as separate jobs, and all of them are required status checks on `main`:

| Job          | Command                                                                                                                                                               |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Format check | `npm run format:check`                                                                                                                                                |
| Lint         | `npm run lint`                                                                                                                                                        |
| Typecheck    | `npm run typecheck`, then `npm run typecheck:skills` (the agent skills' helpers and tooling)                                                                          |
| Test         | `npm run check:skills`, `npm run test:coverage` and `npm run test:skills:coverage`; on PRs, pharn-gate checks diff coverage (80%, `.pharn/ci.yml`) and test integrity |
| Build        | build, exports, package contents, and `check:install` against the packed tarball                                                                                      |
| Action pins  | `npm run check:pins` (every Action pinned to a SHA)                                                                                                                   |

Two more jobs cover the agent skills. They are not required checks until the `main` ruleset lists them:

| Job                  | Command                                                                                                                           |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Agent skills         | `test:skills`, then `skills:prepare-integration` and `test:skills:integration`                                                    |
| Agent skills install | on Node 24: the Skills CLI installs the five skills into an empty repository; `claude plugin validate --strict` on both manifests |

`check:skills` is in the required `Test` job, so a skill copy patched by hand, or a version bump that
leaves the range the skills accept, blocks the merge. `test:skills:coverage` is there so that Pharn Guard
reads the coverage of the skills' helpers too.

Every job in `ci.yml` runs on the Node version in `.nvmrc`, which is the `engines` floor.

CodeQL (`Analyze (javascript-typescript)`) and `gitleaks` run in their own workflows and are
required checks too. A separate, non-required
`node-latest` workflow tests Node 24, including installation of the packed package. The same
workflow's `Platform smoke` jobs run `npm ci`, build, `check:exports` and `npm test` on
`windows-latest` and `macos-latest` on the `.nvmrc` floor; they are not required, and their names
must not match a required check.
`check:install` uses temporary consumer projects and installs lockfile-pinned TypeScript, Node
types and `isolated-vm`; it needs registry access and the native addon build prerequisites. The job names are a contract with the branch ruleset:
renaming one means updating the ruleset too.
The ruleset also requires two checks from the Socket Security GitHub App, `Socket Security: Project
Report` and `Socket Security: Pull Request Alerts`. No workflow in this repo produces them; if Socket
renames a check, the ruleset must be edited.

A `nightly` workflow, not a PR check, runs `node bench/overhead.mjs` (agent-on versus agent-off,
tables in the job summary; fails when the verdict on its overhead budget is `exceeded`) and
`node bench/soak.mjs` (fails on heap growth or leaked workers and child processes). Neither blocks
a merge. See `bench/README.md`.

## Agent skills

The five skills users install are in `plugins/pharn-node-diagnostics/skills/`. Write a skill's
instructions in its `SKILL.md`. Its `references/`, `scripts/` and `agents/` folders are generated: edit
`agent-skills/knowledge/` or `agent-skills/runtime/`, then run `npm run skills:build` and commit the
result. `npm run check:skills` fails on a copy that was patched by hand. A change to an option, a
variable, a record or an export that the skills name updates their texts in the same pull request;
`src/release/skills-source.integration.test.ts` fails when they name one the package does not have. See
[`agent-skills/README.md`](agent-skills/README.md).

## Threat model and limits

Pharn Node Diagnostics' own security design is in [`docs/THREAT-MODEL.md`](./docs/THREAT-MODEL.md) and its
limits in [`docs/LIMITS.md`](./docs/LIMITS.md). A change that adds a network listener, a place data
is written or sent, or parsing of untrusted input needs a row in the threat model in the same PR.

## The rules that PRs are checked against

- **`src/agent` has zero external dependencies** and imports nothing from the other
  modules (an ESLint rule enforces both). A PR adding a third-party
  dependency to the agent will not be merged. Use Node core.
- TypeScript strict mode. No `any` without a comment explaining why.
- Streams use `stream/promises` `pipeline()`, never `.pipe()`.
- Worker Thread and sandbox child files live in `src/<module>/workers/`; no inline `eval`-based workers. A worker used only
  by tests lives in a `fixtures/` directory, which the build excludes.
- `async_hooks` is imported only in `src/agent/context.ts`.
- Every stream / worker / plugin execution has explicit error handling. No silent
  failures.
- Counter aggregation uses integer math.
- The agent must not measurably slow the monitored process. A PR that touches a hot path (the
  HTTP `emit` wrapper, the stream `write` wrappers, the samplers, the NDJSON exporter) includes
  before and after tables from `node bench/overhead.mjs` (run `npm run build` first).

## Commits & releases

- **Conventional Commits** (`feat:`, `fix:`, `chore:`, …). PRs are squash-merged, so the PR title
  becomes the commit message on `main` — write it in that style.
- Add a line under **Unreleased** in `CHANGELOG.md` for any user-visible change.
- Releases publish when a version bump merges to `main`: a PR that bumps `package.json`,
  `package-lock.json` and adds a `## [X.Y.Z]` section to `CHANGELOG.md` is the release, and a merge
  without a bump releases nothing. Whether a PR bumps is the author's and reviewer's call; see
  [`docs/RELEASING.md`](./docs/RELEASING.md).
- Keep PRs focused; one logical change per PR.

## Good first issues

Look for the `good-first-issue` label. If you want to pick up something larger,
open an issue first so we can align on approach before you write code.

## Tests

New behavior needs tests. Bug fixes should include a regression test.

Integration tests that spawn processes or use temporary directories take their scaffolding from `test/support.ts` (spawning the built CLI or any node
process, raw HTTP and SSE helpers, temporary directories, the CLI's `counts:` line) and call
`afterAll(cleanup)`. `npm test` builds `dist/` once, in a Vitest global setup
(`test/global-setup.ts`), when it is missing or older than `src/`, `package.json` or
`scripts/build.mjs`; a test never builds it itself.

## Conduct and security

- This project follows the [Code of Conduct](./CODE_OF_CONDUCT.md). By participating you are
  expected to uphold it.
- Found a vulnerability? **Do not open a public issue or PR.** Follow the private disclosure process
  in [`SECURITY.md`](./SECURITY.md).

By contributing, you agree your contributions are licensed under the repository's
[Apache 2.0 license](./LICENSE).
