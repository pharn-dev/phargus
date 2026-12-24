import { nonNegativeInt } from './record-guard.js';

// CORE-1147: how many requests one process served. A separate file from
// commit-requests.ts, which the pharn entry imports without the record guard.

export type RequestMeter = {
  /** A header line, written before a process's samples and spans: a new process, counted from 0. */
  header(): void;
  /** One kept span, by when its request started. */
  span(startTimeMs: number): void;
  /** One kept sample line, as parsed. */
  sample(sample: Record<string, unknown>): void;
};

/**
 * One process's requests in one run, fed in stream order: what the agent's cumulative `requests` grows by. After a
 * header line it grows from 0. A run without one may have joined a running process: its first
 * sample's counter is the starting point, and before it only the spans read count.
 *
 * A span counts on its own only when its request started after the latest sample, whose counter
 * cannot include it (the last spans of a clean exit), and the next increase leaves it out. If the
 * clock is set back in between, such a request can be missed until the next sample, or counted twice
 * until later increases make up for it.
 *
 * An older agent writes no `requests`: its spans are the count, and `add` also gets the spans it
 * dropped.
 */
export function createRequestMeter(add: (requests: number, dropped: number) => void): RequestMeter {
  /** The agent's latest counter: 0 after a header line, undefined before any starting point. */
  let counter: number | undefined;
  /** `counter` plus the spans counted since: the requests that need no counting again. */
  let counted = 0;
  /**
   * A span counts when its request started after this: the time of the latest sample with a counter,
   * or `-Infinity` before one (each span counts).
   */
  let after = -Infinity;
  let droppedSpans = 0;

  return {
    header() {
      counter = 0;
      counted = 0;
      after = -Infinity;
      droppedSpans = 0;
    },
    span(startTimeMs) {
      if (startTimeMs > after) {
        counted += 1;
        add(1, 0);
      }
    },
    sample({ timestamp, requests, dropped }) {
      const total = nonNegativeInt(requests);
      if (total !== undefined) {
        if (counter === undefined) {
          // No header line: the starting point, so nothing is added.
          counted = total;
        } else if (total < counter) {
          // A new process with the same pid (a restarted container) and no header line.
          counted = 0;
        }
        counter = total;
        after = timestamp as number;
        if (total > counted) {
          add(total - counted, 0);
          counted = total;
        }
        return;
      }
      // Once the agent has a counter, a dropped span's request is already in it.
      if (after !== -Infinity) return;
      const lost = nonNegativeInt((dropped as { spans?: unknown } | null | undefined)?.spans);
      if (lost === undefined) return;
      const added = lost >= droppedSpans ? lost - droppedSpans : lost;
      droppedSpans = lost;
      if (added > 0) add(0, added);
    },
  };
}
