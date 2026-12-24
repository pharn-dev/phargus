// Overhead budgets: the soft check the nightly benchmark runs (see "Budget" in bench/README.md).
import { delta } from './stats.mjs';

/** Each budget caps one metric's change of `variant` versus `none` on `workload`. */
export const BUDGETS = [
  { workload: 'trivial', variant: 'full', metric: 'cpuUsPerReq', maxDelta: 0.25 },
  { workload: 'trivial', variant: 'observatory', metric: 'cpuUsPerReq', maxDelta: 0.25 },
  { workload: 'outbound', variant: 'full', metric: 'cpuUsPerReq', maxDelta: 0.25 },
];

/**
 * Judge each budget against a run's `summary`. A median over the budget is `exceeded` only when at
 * least two rounds ran and the variant's lowest round is over the highest `none` round by more than
 * the budget; otherwise it is `noisy`, which never fails a run. A budget whose cells did not run (or
 * failed) is `skipped`. `cv` is reported, not judged.
 */
export function judgeBudgets(summary, budgets = BUDGETS) {
  return budgets.map((budget) => {
    const base = summary[budget.workload]?.none?.[budget.metric];
    const entry = summary[budget.workload]?.[budget.variant]?.[budget.metric];
    const change = entry === undefined ? undefined : delta(entry.median, base?.median);
    if (change === undefined || !Number.isFinite(change)) return { ...budget, status: 'skipped' };
    const lowestDelta = delta(entry.min, base.max);
    const cv = Math.max(base.cv, entry.cv);
    const rounds = Math.min(base.n, entry.n);
    let status = 'within';
    if (change > budget.maxDelta) {
      status = rounds >= 2 && lowestDelta > budget.maxDelta ? 'exceeded' : 'noisy';
    }
    return { ...budget, delta: change, lowestDelta, cv, rounds, status };
  });
}
