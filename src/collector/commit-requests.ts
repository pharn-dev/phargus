// CORE-527: how much traffic each commit served, so "no errors since the deploy" can be told apart
// from "no requests since the deploy". Fed from the collector's `requests` listener callback, which
// reads the request counter on the agent's sample lines (CORE-1147, see request-meter.ts).

/** Most commits counted at once; requests of a commit past this are not counted. */
export const MAX_REQUEST_COMMITS = 100;

/**
 * Requests one commit served since the previous count. `dropped` is 0 with an agent that counts its
 * requests. With an older one, `requests` is the spans the collector received and `dropped` the
 * spans the agent dropped, so the commit served at least `requests` requests. `commit` is absent
 * for a process that named none.
 */
export type CommitRequests = { commit?: string; requests: number; dropped: number };

/** Counts requests per commit for one export interval; fed from a collector listener. */
export type CommitRequestCounter = {
  /** Requests the collector counted since its previous call, on their commit. */
  add(added: CommitRequests): void;
  /**
   * The commits with any request data since the last call, in the order first seen, then starts
   * over. A commit with none is absent, never 0: a process that serves no HTTP has no request count.
   */
  take(): CommitRequests[];
};

function saturatingAdd(a: number, b: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, a + b);
}

export function createCommitRequestCounter(): CommitRequestCounter {
  let counts = new Map<string, CommitRequests>();

  return {
    add({ commit, requests, dropped }) {
      const key = commit ?? '';
      let counted = counts.get(key);
      if (counted === undefined) {
        if (counts.size >= MAX_REQUEST_COMMITS) return;
        counted = { ...(commit === undefined ? {} : { commit }), requests: 0, dropped: 0 };
        counts.set(key, counted);
      }
      counted.requests = saturatingAdd(counted.requests, requests);
      counted.dropped = saturatingAdd(counted.dropped, dropped);
    },
    take() {
      const taken = [...counts.values()];
      counts = new Map();
      return taken;
    },
  };
}
