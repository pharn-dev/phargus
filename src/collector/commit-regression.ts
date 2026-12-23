import { median } from './window-routes.js';
import type { AggregatedWindow } from './window.js';

// CORE-529: compares the windows of the running commit with the windows of the commit that ran
// before it, both as the collector keeps them (its window ring buffer, restored from `persist` when
// that is set). Two process-wide measures, and request time per route template (CORE-1325) over the
// spans that carry one. A span's path is raw and holds ids, so it is never a key: requests without a
// template are not compared. The report is advisory.

/** Fewest windows each commit needs for a measure before it is compared. */
export const MIN_REGRESSION_WINDOWS = 20;

/** Smallest rise of the running commit's median over the previous one that counts, in percent. */
export const MIN_REGRESSION_PERCENT = 25;

/** Smallest rise of the event-loop p99 median that counts: 5 ms, in nanoseconds. */
export const MIN_EVENT_LOOP_P99_RISE_NS = 5_000_000;

/** Smallest rise of the heap-after-GC median that counts: 16 MiB, in bytes. */
export const MIN_HEAP_AFTER_GC_RISE_BYTES = 16_777_216;

/** Smallest rise of a route's request time median that counts: 5 ms, in nanoseconds. */
export const MIN_ROUTE_DURATION_RISE_NS = 5_000_000;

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

/**
 * One route template's request time, in nanoseconds, on both commits: each side's `value` is the
 * median of its windows' `medianNs`, over the windows that list the template.
 */
export type RouteComparison = {
  route: string;
  verdict: Exclude<RegressionVerdict, 'not-enough-data'>;
  previous: CommitMeasure;
  current: CommitMeasure;
};

export type CommitRouteReport = {
  /** The templates with enough windows on both commits: regressions first, then by route. */
  comparisons: RouteComparison[];
  /** How many templates have fewer than MIN_REGRESSION_WINDOWS windows on either commit. */
  notEnoughData: number;
  /** Spans with a template that the windows of both commits left out (`WindowRoutes.dropped`). */
  dropped: number;
};

/**
 * Always advisory: a commit is where a change was seen, not proof that its code caused it. `routes`
 * is absent when no window of either commit saw a span with a route template.
 */
export type CommitRegressionReport = {
  advisory: true;
  comparisons: CommitComparison[];
  routes?: CommitRouteReport;
};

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

/** The rule every measure shares; `floor` is the smallest absolute rise that counts. */
function verdictOf(before: CommitMeasure, after: CommitMeasure, floor: number): RegressionVerdict {
  if (before.windows < MIN_REGRESSION_WINDOWS || after.windows < MIN_REGRESSION_WINDOWS) {
    return 'not-enough-data';
  }
  // BigInt keeps the percentage compare exact for any safe integer.
  const risen =
    BigInt(after.value) * 100n >= BigInt(before.value) * BigInt(100 + MIN_REGRESSION_PERCENT);
  return risen && after.value - before.value >= floor ? 'regression' : 'no-regression';
}

function measureOf(commit: string, values: number[]): CommitMeasure {
  return { commit, value: median(values), windows: values.length };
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
  return measureOf(commit, values);
}

/** Every route template the two commits' windows list, or undefined when they list none. */
function compareRoutes(
  windows: readonly AggregatedWindow[],
  previous: string,
  current: string,
): CommitRouteReport | undefined {
  const byRoute = new Map<string, { before: number[]; after: number[] }>();
  let dropped = 0;
  let seen = false;
  for (const { commit, routes } of windows) {
    if (routes === undefined || (commit !== previous && commit !== current)) continue;
    seen = true;
    dropped = Math.min(Number.MAX_SAFE_INTEGER, dropped + routes.dropped);
    for (const { route, medianNs } of routes.items) {
      let sides = byRoute.get(route);
      if (sides === undefined) {
        sides = { before: [], after: [] };
        byRoute.set(route, sides);
      }
      (commit === current ? sides.after : sides.before).push(medianNs);
    }
  }
  if (!seen) return undefined;
  const comparisons: RouteComparison[] = [];
  let notEnoughData = 0;
  for (const [route, sides] of byRoute) {
    const before = measureOf(previous, sides.before);
    const after = measureOf(current, sides.after);
    const verdict = verdictOf(before, after, MIN_ROUTE_DURATION_RISE_NS);
    if (verdict === 'not-enough-data') {
      notEnoughData += 1;
    } else {
      comparisons.push({ route, verdict, previous: before, current: after });
    }
  }
  const rank = (c: RouteComparison): number => (c.verdict === 'regression' ? 0 : 1);
  comparisons.sort((a, b) => rank(a) - rank(b) || (a.route < b.route ? -1 : 1));
  return { comparisons, notEnoughData, dropped };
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
    return {
      measure,
      verdict: verdictOf(before, after, floor),
      previous: before,
      current: after,
    };
  });
  const routes = compareRoutes(windows, previous, current);
  return { advisory: true, comparisons, ...(routes === undefined ? {} : { routes }) };
}
