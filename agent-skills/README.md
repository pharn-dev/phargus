# Agent skills: sources and tooling

Five agent skills for Codex and Claude Code: Pharn Node Diagnostics setup, Node.js runtime
diagnostics, memory analysis, fix verification, and alert rules. This directory holds their
sources and tooling. The installable plugin is generated into
[`plugins/pharn-node-diagnostics/`](../plugins/pharn-node-diagnostics) at the repository root.

Status: 0.4.0, for `pharn-node-diagnostics` 0.10.x. The deterministic checks pass in CI. No
reviewed eval run is recorded for 0.4.0; one was read by an agent only. See [VERIFICATION.md](VERIFICATION.md).

The skills share one tested contract with the package they sit next to. Each skill carries its
own references and Node-core-only helpers, so one copied skill works without this checkout or its
development dependencies. The tools need no MCP server and no hosted account.

## Install

### Skills CLI

```bash
npx skills add pharn-dev/pharn-node-diagnostics --skill 'pharn-node-diagnostics-*'
```

The [Skills CLI](https://github.com/vercel-labs/skills) needs Node 22.20 or later. Add
`--agent codex` or another agent name to choose where the skills go.

### Claude Code plugin

```bash
claude plugin install pharn-node-diagnostics --marketplace pharn-dev/pharn-node-diagnostics
```

This form needs Claude Code 2.1.292 or later. In a session, the same is
`/plugin install pharn-node-diagnostics --marketplace pharn-dev/pharn-node-diagnostics`. Plugin skills
are namespaced, for example `/pharn-node-diagnostics:pharn-node-diagnostics-diagnose`. For local
development use `claude --plugin-dir /absolute/path/to/plugins/pharn-node-diagnostics`.

### Codex plugin

```bash
codex plugin marketplace add pharn-dev/pharn-node-diagnostics
codex plugin add pharn-node-diagnostics@pharn-node-diagnostics
```

Codex ignores a marketplace whose plugin path is its own root and does not copy symlinks, so the
plugin stays in a real subdirectory.

### One standalone skill

Copy a complete `plugins/pharn-node-diagnostics/skills/pharn-node-diagnostics-diagnose` directory
into the application's `.agents/skills/` for Codex, or `.claude/skills/` for Claude Code. The
directory includes its scripts and references; do not copy `SKILL.md` alone.

### Coming from Phargus

Pharn Node Diagnostics was named Phargus until 2026-12-29, and its skills were `phargus-*` in the
plugin `phargus`. Nothing replaces them in place: remove the old plugin and any `phargus-*` skill
directories, then install from here. Do not keep the plugin and standalone copies of the same
skill in one client.

## Workflows

| Skill                           | Example request                                                             | Result                                           |
| ------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------ |
| pharn-node-diagnostics-setup    | Connect Pharn Node Diagnostics to this application and verify the dashboard | Reproducible startup, observed samples and spans |
| pharn-node-diagnostics-diagnose | Investigate slow requests using this recording                              | Evidence, hypotheses and next experiment         |
| pharn-node-diagnostics-verify   | Check whether this performance fix helped                                   | Controlled before/after comparison               |
| pharn-node-diagnostics-memory   | Investigate growing RSS and these snapshots                                 | Memory categories, snapshot diffs and limits     |
| pharn-node-diagnostics-rules    | Alert on sustained lag and replay these recordings                          | Executable, tested rules and activation recipe   |

## Tools and data

The helpers need Node >=22.18.0. See [knowledge/tools.md](knowledge/tools.md) for the command
options and [knowledge/data.md](knowledge/data.md) for units and the limits of the evidence.
Installed copies hold these under `references/`. From the repository root:

```bash
node plugins/pharn-node-diagnostics/skills/pharn-node-diagnostics-diagnose/scripts/pharn-node-diagnostics.mjs summarize --file /captures/raw.ndjson
```

Commands write JSON with `schemaVersion: 1` to stdout. `doctor`, `collect`, `heap` and `rules`
resolve the application's package with `--project`; `summarize`, `compare` and `capture` need no
installed package. Sandbox rules also need the optional `isolated-vm` peer.

The helpers accept installed versions `>=0.10.0 <0.11.0`. See
[the tested contract](knowledge/compatibility.md).

## Develop and verify

Run these from the repository root. There is one `package.json`, the root one.

```bash
npm run skills:build
npm run check:skills
npm run typecheck:skills
npm run test:skills
npm run skills:prepare-integration
npm run test:skills:integration
```

- **Where to edit.** Write a skill's instructions in
  `plugins/pharn-node-diagnostics/skills/<name>/SKILL.md`. Edit shared references in `knowledge/`
  and helpers in `runtime/`, then run `npm run skills:build`. The copied scripts and references,
  the plugin's `LICENSE` and its two manifests are generated and committed. Never patch one copy.
- **`check:skills`** fails on a stale copy, on a skill that breaks the checks in
  `scripts/validate.mjs`, and when the version in the root `package.json` leaves the range in
  `compatibility.json`. A version bump that leaves it updates `compatibility.json`,
  `runtime/upstream.mjs` and the texts in the same change.
- **The integration suite** tests the skills against this tree. `skills:prepare-integration`
  builds the package, packs it and installs the tarball, with `isolated-vm`, into a scratch
  application in the system's temporary folder.
- **The helpers import Node core only** and run without this repository's development
  dependencies. `typecheck:skills` checks them with TypeScript `strict` and `checkJs`.
- **The marketplaces** (`.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`)
  are written by hand. `check:skills` checks that both point at the plugin directory.

`npm run skills:eval` runs eight cases in Codex and in Claude Code, one after another, with the
clients' default models. It needs both clients installed and signed in, so it runs locally and
not in CI. See [evals/README.md](evals/README.md) for the rubric. After reading a run, the reviewer
adds one row to [VERIFICATION.md](VERIFICATION.md) under their own name. An agent never adds one.

`node agent-skills/scripts/package.mjs` writes ZIP archives of the plugin and of each skill to the
ignored `agent-skills/dist/`.

## License

Apache-2.0. Copyright 2026 Przemek Galarowicz. See [LICENSE](LICENSE).
