# 0002 — Which signals may open an incident with nobody looking

> **Dropped.** The target was dropped on 2026-12-28 and the code was removed in 0.10.0 (CORE-1928). This
> record stays as history.

> **Status: decided, not built** (CORE-530, LP5.3; epic CORE-490). Nothing here exists yet. The
> rules on the pharn.dev side are pharn-app CORE-515 ("the rules for a fix that nobody clicked");
> this record names the same rules with the same defaults. The signals come from LP5.1 (CORE-528,
> "new on this commit") and LP5.2 (CORE-529, the runtime-regression report), both in progress.

## Decision

Pharn Node Diagnostics can say three things by itself: an error is **new on this commit**, an error is **back
after its fix**, a measure **got worse on this commit**. Only the first two may start an unattended
fix run, and only under the limits below. A runtime regression only tells a person.

1. **Pharn Node Diagnostics starts nothing.** It sends what decision 0001 allows, and pharn.dev decides. Turning a
   signal into a fix run happens on pharn.dev, under the workspace's rules (CORE-515).
2. **No new data for errors.** Both error signals are worked out on pharn.dev from fields 0001
   already sends: the signature, the commit, the count, first and last seen, and the per-commit
   request counts (`traffic`, CORE-527). Pharn Node Diagnostics sends no signal name, no flag and no new field.
3. **A runtime regression sends nothing.** It stays in Pharn Node Diagnostics (the dashboard and the alert sinks).
   Sending it would be a new kind of data (a measure, two numbers, two commits); before any is
   sent, the list in pharn-app CORE-499 must be extended by a new decision record, and the link
   would send it only when the operator turns it on, as 0001 does for errors.
4. **Off by default.** No repository gets an unattended run until its workspace turns it on and the
   repository opts in. When on: **one run per repository per day**.
5. **Evidence first.** An error signal that does not meet the minimum below only notifies.

## Signals

| Signal             | May start a fix run | Minimum evidence before a run (all must hold)                                                                                                                                                                                                                |
| ------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| New on this commit | Yes                 | The signature was never received for an earlier commit under the same key. At least **100 requests** counted on the new commit, at least **3 occurrences** of the group on it, at least **10 minutes** since the first payload that counted a request on it. |
| Back after a fix   | Yes                 | The group was marked fixed by a merged pull request (LA2.5), and comes back on a later commit with the same numbers: **100 requests**, **3 occurrences**, **10 minutes**.                                                                                    |
| Runtime regression | No, notifies only   | LP5.2's own minimum sample ("not enough data" below it). Nothing is sent to pharn.dev.                                                                                                                                                                       |

For both error signals:

- **Requests are counted, not guessed.** A commit with no request count (a process that serves no
  HTTP) never meets the minimum, so its errors only notify. A count marked `lowerBound` counts as
  its `requests`.
- **The error must point at code.** At least one in-app frame that a source map mapped (not
  `unmapped`). A group without one only notifies: the fix would have no file it may touch (rule 7).
- **Time is Pharn Node Diagnostics' view of the deploy.** Pharn Node Diagnostics does not see the deploy itself; the clock starts
  at the first payload that counted a request on the commit.

The runtime regression may start runs only after LP5.2 has been measured on real services (at least
3 services for at least 4 weeks, with fewer than 1 report in 10 judged wrong by a person) and a new
decision record replaces this row.

## The rules (same as pharn-app CORE-515)

1. **Which errors qualify:** new since a deploy (LP5.1) and back after a fix, with the evidence
   above, which is also the rate floor. A match to a pull request (LA2.5) is required for "back
   after a fix" (it is how the fix is known) and not for "new". A line the check had flagged as
   untested is not required.
2. **Limits:** **1 fix run per repository per day** (a rolling 24 hours), **1 attempt per
   incident**. After the last failed attempt the run gives up: people are told, and that signature
   gets no further unattended run until a person reopens it. A group that comes back after a fix
   that was itself an unattended run only notifies.
3. **One switch per workspace** stops every unattended run at once, including runs in progress. Any
   workspace member may stop; only a workspace admin may turn it back on.
4. **Who is told, and when:** the workspace's admins and the repository's notification target, on
   start, on a draft pull request, and on giving up. A notify-only signal is told once per incident.
5. **What never happens:** no merge, no push by the app, no run on a repository that did not opt in.
   On the Pharn Node Diagnostics side, nothing outside the 0001 allow-list is sent.
6. **Where the rules live:** in the workspace policy next to P01 to P16, versioned and served to the
   Action, so a run can say which version allowed it. The stop switch lives in workspace settings,
   so it takes effect at once.
7. **What a fix may touch:** the files of the error's mapped in-app frames, the test files that
   exercise them, never a path P11 or P13 protects.

## Who can turn each signal off

| Signal             | In Pharn Node Diagnostics' configuration (the service's operator)                                                                                                   | In the workspace's rules on pharn.dev (workspace admins)                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| New on this commit | Unsetting `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` stops everything the link sends (exists today). The local alert of LP5.1 gets its own setting with CORE-528 (planned). | Per signal, per repository, and the stop switch (rules 3 and 6).                             |
| Back after a fix   | Unsetting `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`, as above. No separate setting: it uses the same error groups.                                                         | Per signal, per repository, and the stop switch.                                             |
| Runtime regression | The report of LP5.2 is local and advisory; its settings come with CORE-529 (planned). Nothing is sent, so there is nothing to turn off on the link.                 | Nothing to turn off until a later decision lets it be sent; then it is opt-in on both sides. |

So: **both**. Pharn Node Diagnostics' side is all or nothing (the key), because the error signals use the same
error groups as the error list. Choosing signals one by one is done on pharn.dev.

## Why the regression waits

A new error has a stack that points at code, and a person can check the fix against it. A slower
p99 or a larger heap after GC points at no line, varies with load, and LP5.2 has not been measured
on real services yet. A fix run started from it would guess. Telling a person costs little; a wrong
draft pull request every day costs their trust.

## Consequences

- [`THREAT-MODEL.md`](../THREAT-MODEL.md) row F4 covers the new risk: someone who can cause errors
  in production can cause fix runs. The limits of CORE-515, named above, are the answer.
- The payload and its schema ([`schema/production-errors.v1.json`](../schema/production-errors.v1.json))
  do not change for this decision.
- Sending a runtime regression needs a new decision record and an extension of pharn-app CORE-499
  first.
