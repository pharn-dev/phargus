# Verification — Pharn Node Diagnostics

One row per eval run that a person reviewed. CI runs the deterministic checks;
the model evals need credentials and run locally, so this table is the only
record of behavioral review.

## Reviewed runs

| Date       | Commit  | Clients     | Cases passed | Reviewer          | Note                                                                                                       |
| ---------- | ------- | ----------- | ------------ | ----------------- | ---------------------------------------------------------------------------------------------------------- |
| 2026-11-24 | 6e29a17 | Claude Code | 8/8          | PrzemekGalarowicz | Codex was blocked by its usage limit, so it did not run; setup passed on a rerun with a 600 s trial limit. |

That run was made on the skills' 0.2.x texts, in the repository they lived in until 2026-12-28, and
its commit is in that repository. No reviewed run covers 0.3.0, the first version in this
repository, or 0.4.0.

## Runs read by an agent only

No person has confirmed these against the rubric, so they are not reviewed runs. When a person has read
one, they move it to the table above under their own handle.

| Date       | Commit  | Clients            | Cases passed | Read by                                 | Note                                                                                         |
| ---------- | ------- | ------------------ | ------------ | --------------------------------------- | -------------------------------------------------------------------------------------------- |
| 2026-12-30 | 737e632 | Codex, Claude Code | 16/16        | Claude Opus 5.6, at the owner's request | Codex setup passed on a rerun with a 600 s trial limit; the first try hit the 180 s default. |

## Adding a row

1. From the repository root: `npm run skills:prepare-integration`, then `npm run skills:eval`. It runs
   the eight cases in Codex and in Claude Code and writes
   `agent-skills/evals/results/<run>/report.json` and the transcripts, which are git-ignored.
2. Read each trial's final response and transcript against the rubric in
   [evals/README.md](evals/README.md).
3. In a normal pull request, add one row: the date, the commit SHA you ran, the
   clients, the cases passed out of the total, your GitHub handle, and one
   sentence on anything notable. Only the person who reviewed the run adds it,
   under their own handle; an agent never adds a row for someone.
