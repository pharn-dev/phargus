import type { AggregatedWindow } from './window.js';

// CORE-529: compares the windows of the running commit with the windows of the commit that ran
// before it, both as the collector keeps them (its window ring buffer, restored from `persist` when
// that is set). Process-wide measures only: a span's path is raw and holds ids, and its route template
// is there only when a framework integration records one, so request time per route is not compared
// yet. The report is advisory.

/** Fewest windows each commit needs for a measure before it is compared. */
export const MIN_REGRESSION_WINDOWS = 20;

/** Smallest rise of the running commit's median over the previous one that counts, in percent. */
export const MIN_REGRESSION_PERCENT = 25;

/** Smallest rise of the event-loop p99 median that counts: 5 ms, in nanoseconds. */
export const MIN_EVENT_LOOP_P99_RISE_NS = 5_000_000;

/** Smallest rise of the heap-after-GC median that counts: 16 MiB, in bytes. */
export const MIN_HEAP_AFTER_GC_RISE_BYTES = 16_777_216;

/**
 * `eventLoop.p99`: each window's event-loop p99, in nanoseconds, over windows with at least one
 * sample not taken right after a stop. `heapAfterGc`: each window's `memory.heapUsedLast`, in
 * bytes, over windows in which a GC ran.
 */
export type RegressionMeasure = 'eventLoop.p99' | 'heapAfterGc';

/**
 * `regression`: both commits have at least MIN_REGRESSION_WINDOWS windows and the running commit's
 * median rose by at least MIN_REGRESSION_PERCENT and the measure's absolute floor. `no-regression`:
 * both have enough windows and it did not. `not-enough-data`: either has too few.
 */
export type RegressionVerdict = 'regression' | 'no-regression' | 'not-enough-data';

/** One commit's side of a comparison: the median of its windows' values (0 with no windows). */
export type CommitMeasure = { commit: string; value: number; windows: number };

export type CommitComparison = {
  measure: RegressionMeasure;
  verdict: RegressionVerdict;
  previous: CommitMeasure;
  current: CommitMeasure;
};

/** Always advisory: a commit is where a change was seen, not proof that its code caused it. */
export type CommitRegressionReport = { advisory: true; comparisons: CommitComparison[] };

const MEASURES: ReadonlyArray<{
  measure: RegressionMeasure;
  floor: number;
  /** The window's value for the measure, or undefined when the window does not count for it. */
  valueOf: (window: AggregatedWindow) => number | undefined;
}> = [
  {
    measure: 'eventLoop.p99',
    floor: MIN_EVENT_LOOP_P99_RISE_NS,
    valueOf: (w) => (w.count > (w.suspended?.count ?? 0) ? w.eventLoop.p99 : undefined),
  },
  {
    measure: 'heapAfterGc',
    floor: MIN_HEAP_AFTER_GC_RISE_BYTES,
    valueOf: (w) => (w.gc.count > 0 ? w.memory.heapUsedLast : undefined),
  },
];

/** The lower median of integers, or 0 for none. */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  return values[Math.floor((values.length - 1) / 2)] ?? 0;
}

function side(
  windows: readonly AggregatedWindow[],
  commit: string,
  valueOf: (window: AggregatedWindow) => number | undefined,
): CommitMeasure {
  const values: number[] = [];
  for (const window of windows) {
    if (window.commit !== commit) continue;
    const value = valueOf(window);
    if (value !== undefined) values.push(value);
  }
  return { commit, value: median(values), windows: values.length };
}

/**
 * The running commit (the newest window's) against the commit of the newest window before it that
 * names another one, over `windows` oldest first. Undefined when the newest window names no commit
 * or no earlier window names a different one: there is nothing to compare.
 */
export function compareCommits(
  windows: readonly AggregatedWindow[],
): CommitRegressionReport | undefined {
  const current = windows.at(-1)?.commit;
  if (current === undefined) return undefined;
  let previous: string | undefined;
  for (let i = windows.length - 2; i >= 0 && previous === undefined; i -= 1) {
    const commit = windows[i]?.commit;
    if (commit !== undefined && commit !== current) previous = commit;
  }
  if (previous === undefined) return undefined;
  const comparisons = MEASURES.map(({ measure, floor, valueOf }): CommitComparison => {
    const before = side(windows, previous, valueOf);
    const after = side(windows, current, valueOf);
    let verdict: RegressionVerdict = 'not-enough-data';
    if (before.windows >= MIN_REGRESSION_WINDOWS && after.windows >= MIN_REGRESSION_WINDOWS) {
      // BigInt keeps the percentage compare exact for any safe integer.
      const risen =
        BigInt(after.value) * 100n >= BigInt(before.value) * BigInt(100 + MIN_REGRESSION_PERCENT);
      verdict = risen && after.value - before.value >= floor ? 'regression' : 'no-regression';
    }
    return { measure, verdict, previous: before, current: after };
  });
  return { advisory: true, comparisons };
}
