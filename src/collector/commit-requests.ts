// CORE-527: how much traffic each commit served, so "no errors since the deploy" can be told apart
// from "no requests since the deploy". What the collector's `requests` listener callback gets, from the
// request counter on the agent's sample lines (CORE-1147, see request-meter.ts).

/**
 * Requests one commit served since the previous count. `dropped` is 0 with an agent that counts its
 * requests. With an older one, `requests` is the spans the collector received and `dropped` the
 * spans the agent dropped, so the commit served at least `requests` requests. `commit` is absent
 * for a process that named none.
 */
export type CommitRequests = { commit?: string; requests: number; dropped: number };
