import type { SpanRecord } from '../agent/span-record.js';
import type { AggregatedWindow } from './window.js';

// CORE-527: how much traffic each commit served, so "no errors since the deploy" can be told apart
// from "no requests since the deploy". Counted from what the collector already receives: one span
// per incoming HTTP request, and the agent's cumulative span-drop counter on each window. The agent
// does no extra work for it.

/** Most commits counted at once; a span or drop of a commit past this is not counted. */
export const MAX_REQUEST_COMMITS = 100;

/**
 * One commit's requests since the last `take()`: `requests` spans the collector received and
 * `dropped` spans the agent dropped (its buffer or output queue was full), so the commit served at
 * least `requests` requests. `commit` is absent for a process that named none.
 */
export type CommitRequests = { commit?: string; requests: number; dropped: number };

/** Counts requests per commit for one export interval; fed from a collector listener. */
export type CommitRequestCounter = {
  /** One kept span: one request of the span's commit. */
  span(span: SpanRecord): void;
  /** One closed window: the spans the agent dropped since the commit's previous window. */
  window(window: AggregatedWindow): void;
  /**
   * The commits with any span data since the last call (a request or a dropped span), in the
   * order first seen, then starts over. A commit with no span data is absent, never 0: a process
   * that serves no HTTP has no request count.
   */
  take(): CommitRequests[];
};

function saturatingAdd(a: number, b: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, a + b);
}

export function createCommitRequestCounter(): CommitRequestCounter {
  let counts = new Map<string, CommitRequests>();
  /** Each commit's cumulative span-drop counter at its latest window, kept across intervals. */
  const lastDropped = new Map<string, number>();

  const entry = (commit: string | undefined): CommitRequests | undefined => {
    const key = commit ?? '';
    let found = counts.get(key);
    if (found === undefined) {
      if (counts.size >= MAX_REQUEST_COMMITS) return undefined;
      found = { ...(commit === undefined ? {} : { commit }), requests: 0, dropped: 0 };
      counts.set(key, found);
    }
    return found;
  };

  return {
    span(span) {
      const counted = entry(span.commit);
      if (counted !== undefined) counted.requests = saturatingAdd(counted.requests, 1);
    },
    window(window) {
      const key = window.commit ?? '';
      const total = window.dropped.spans;
      const previous = lastDropped.get(key) ?? 0;
      // A counter below the previous one is a new process of the same commit: it counts from 0.
      const added = total >= previous ? total - previous : total;
      if (lastDropped.has(key) || lastDropped.size < MAX_REQUEST_COMMITS) {
        lastDropped.set(key, total);
      }
      if (added === 0) return;
      const counted = entry(window.commit);
      if (counted !== undefined) counted.dropped = saturatingAdd(counted.dropped, added);
    },
    take() {
      const taken = [...counts.values()];
      counts = new Map();
      return taken;
    },
  };
}
