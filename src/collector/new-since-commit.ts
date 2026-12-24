import type { ErrorRecord } from '../agent/error-record.js';
import type { CommitRequests } from './commit-requests.js';
import { errorSignature } from './error-signature.js';
import type { AggregatedWindow } from './window.js';

// CORE-528 (LP5.1): "new since this commit", the signal that most often means "the last deploy broke
// this". The collector remembers which error signatures it saw on the current commit and on the one
// before, and raises one alert per signature seen on the current commit and not on the previous one,
// once the current commit has served NEW_SINCE_COMMIT_MIN_REQUESTS requests. With no previous commit
// in memory (the first commit this collector sees, or the first after a restart without `persist`)
// nothing is raised: that commit is the baseline.

/** Requests a commit serves before its new signatures are raised: no alert on a cold start. */
export const NEW_SINCE_COMMIT_MIN_REQUESTS = 100;

/** Most signatures remembered per commit; a new one past this on a commit is not remembered. */
export const MAX_COMMIT_SIGNATURES = 1000;

/**
 * An error signature first seen on `commit`, not seen on `previousCommit`. It names the error by its
 * signature and class only: no message and no path. `memory` says how far back "not seen" reaches:
 * `persisted` (windows restored from `persist` count) or `since-start` (no persistence: memory
 * starts when the collector starts, and a restart forgets).
 */
export type NewSinceCommitAlert = {
  kind: 'new-since-commit';
  state: 'firing';
  signature: string;
  class: string;
  commit: string;
  previousCommit: string;
  /** Requests the commit had served when the alert was raised (at least the minimum, 100). */
  requests: number;
  memory: 'persisted' | 'since-start';
  windowStart: number;
  windowEnd: number;
};

type CommitErrors = {
  commit: string;
  requests: number;
  /** By signature: the error's class and whether it was raised (or must never be). */
  signatures: Map<string, { class: string; raised: boolean }>;
};

export type NewSinceCommitTracker = {
  /**
   * A window restored from disk: its commit and the errors it lists on that commit are remembered,
   * never raised. One it lists on another commit (another process's) is not.
   */
  restore(window: AggregatedWindow): void;
  /** Requests the followed process's commit served since the previous call, from any process on it. */
  requests(added: CommitRequests): void;
  /** One kept error on the followed process's commit, after symbolization: its signature is remembered. */
  error(error: ErrorRecord): void;
  /** One closed window: the alerts now due on the window's commit, in the order first seen. */
  window(window: AggregatedWindow): NewSinceCommitAlert[];
};

export function createNewSinceCommitTracker(
  memory: NewSinceCommitAlert['memory'],
): NewSinceCommitTracker {
  let previous: CommitErrors | undefined;
  let current: CommitErrors | undefined;

  /** The current commit's entry; a different commit becomes current and the old one previous. */
  const on = (commit: string): CommitErrors => {
    if (current === undefined || current.commit !== commit) {
      previous = current;
      current = { commit, requests: 0, signatures: new Map() };
    }
    return current;
  };

  const remember = (commit: string, signature: string, className: string, raised: boolean) => {
    const { signatures } = on(commit);
    if (!signatures.has(signature) && signatures.size < MAX_COMMIT_SIGNATURES) {
      signatures.set(signature, { class: className, raised });
    }
  };

  return {
    restore(window) {
      if (window.commit === undefined) return;
      on(window.commit);
      for (const item of window.errors?.items ?? []) {
        if ((item.commit ?? window.commit) !== window.commit) continue;
        remember(window.commit, item.signature, item.class, true);
      }
    },
    requests({ commit, requests }) {
      if (commit === undefined) return;
      const entry = on(commit);
      entry.requests = Math.min(Number.MAX_SAFE_INTEGER, entry.requests + requests);
    },
    error(error) {
      if (error.commit === undefined) return;
      remember(error.commit, errorSignature(error).signature, error.class, false);
    },
    window(window) {
      const due: NewSinceCommitAlert[] = [];
      if (
        current === undefined ||
        previous === undefined ||
        window.commit !== current.commit ||
        current.requests < NEW_SINCE_COMMIT_MIN_REQUESTS
      ) {
        return due;
      }
      for (const [signature, entry] of current.signatures) {
        if (entry.raised || previous.signatures.has(signature)) continue;
        entry.raised = true;
        due.push({
          kind: 'new-since-commit',
          state: 'firing',
          signature,
          class: entry.class,
          commit: current.commit,
          previousCommit: previous.commit,
          requests: current.requests,
          memory,
          windowStart: window.start,
          windowEnd: window.end,
        });
      }
      return due;
    },
  };
}
