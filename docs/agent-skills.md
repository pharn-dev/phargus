# Use it with a coding agent

This repository holds five skills, in [`plugins/pharn-node-diagnostics`](../plugins/pharn-node-diagnostics).
Ask your agent in plain language, for example "why
did this app get slower?", and it picks the skill.

| Skill                             | What it does                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| `pharn-node-diagnostics-setup`    | Connects your app and checks that the dashboard receives real samples                           |
| `pharn-node-diagnostics-diagnose` | Investigates slow requests, event loop stalls, GC pressure and stream backpressure              |
| `pharn-node-diagnostics-verify`   | Compares measurements before and after a fix: it helped, it made things worse, or it is unclear |
| `pharn-node-diagnostics-memory`   | Separates heap, RSS and buffer growth, and reads heap snapshot summaries and diffs              |
| `pharn-node-diagnostics-rules`    | Turns a problem you saw into an alert or a rule, and replays it before you turn it on           |

## Install

With the [Skills CLI](https://github.com/vercel-labs/skills), which needs Node 22.20 or later:

```bash
npx skills add pharn-dev/pharn-node-diagnostics --skill 'pharn-node-diagnostics-*'
```

Or as a Claude Code plugin, with Claude Code 2.1.292 or later:

```bash
claude plugin install pharn-node-diagnostics --marketplace pharn-dev/pharn-node-diagnostics
```

In a Claude Code session the same is
`/plugin install pharn-node-diagnostics --marketplace pharn-dev/pharn-node-diagnostics`.

If you installed the `phargus-*` skills or the `phargus` plugin, remove them first. These replace them under a
new name.

The skills are written for version 0.10.x. Each one says so in its `references/compatibility.md`.
[`agent-skills/README.md`](../agent-skills/README.md) has the Codex install, the helper tools and how to change
a skill.
