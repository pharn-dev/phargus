# Use it with a coding agent

[`.agents/skills`](../.agents/skills) holds five skills. Ask your agent in plain language, for example "why
did this app get slower?", and it picks the skill.

| Skill                             | What it does                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| `pharn-node-diagnostics-setup`    | Connects your app and checks that the dashboard receives real samples                           |
| `pharn-node-diagnostics-diagnose` | Investigates slow requests, event loop stalls, GC pressure and stream backpressure              |
| `pharn-node-diagnostics-verify`   | Compares measurements before and after a fix: it helped, it made things worse, or it is unclear |
| `pharn-node-diagnostics-memory`   | Separates heap, RSS and buffer growth, and reads heap snapshot summaries and diffs              |
| `pharn-node-diagnostics-rules`    | Turns a problem you saw into an alert or a rule, and replays it before you turn it on           |

## Install

Copy the `pharn-node-diagnostics-*` folders into your project's skills folder. For Claude Code that is
`.claude/skills/`.

The skills are written for version 0.10.x. Each one says so in its `references/compatibility.md`.
