import { describe, expect, it } from 'vitest';
import { BUDGETS, judgeBudgets } from './budget.mjs';
import { spread } from './stats.mjs';

const BUDGET = { workload: 'trivial', variant: 'full', metric: 'cpuUsPerReq', maxDelta: 0.25 };

// CPU µs/req per round of the nightly run 50270911006 of 2026-12-18 (commit 647c487), which failed
// on runner noise.
const NIGHTLY_NONE = [26.706, 23.458, 23.423];
const NIGHTLY_FULL = [28.888, 30.255, 31.147];

/** Judge the trivial budget on the given rounds of each cell. */
function judge(none, full) {
  const summary = {
    trivial: { none: { cpuUsPerReq: spread(none) }, full: { cpuUsPerReq: spread(full) } },
  };
  return judgeBudgets(summary, [BUDGET])[0];
}

function raisedByHalf(rounds) {
  return rounds.map((value) => value * 1.5);
}

describe('judgeBudgets', () => {
  it('records the trivial full-versus-none CPU budget at +25%', () => {
    expect(BUDGETS).toEqual([BUDGET]);
  });

  it('does not fail the nightly run of 2026-12-18, whose rounds are close together', () => {
    const result = judge(NIGHTLY_NONE, NIGHTLY_FULL);
    expect(result).toMatchObject({ status: 'noisy', rounds: 3 });
    expect(result.delta).toBeCloseTo(0.29, 2);
    expect(result.lowestDelta).toBeCloseTo(0.082, 3);
    // Under the former 10% limit on the coefficient of variation, so the old rule failed the run.
    expect(result.cv).toBeLessThan(0.1);
  });

  it('fails a planted +50% in every round, at the same runner noise', () => {
    const overNone = judge(NIGHTLY_NONE, raisedByHalf(NIGHTLY_NONE));
    expect(overNone.status).toBe('exceeded');
    expect(overNone.lowestDelta).toBeCloseTo(0.316, 3);

    const overFull = judge(NIGHTLY_NONE, raisedByHalf(NIGHTLY_FULL));
    expect(overFull.status).toBe('exceeded');
    expect(overFull.lowestDelta).toBeCloseTo(0.623, 3);
  });

  it('passes a delta within the budget', () => {
    const result = judge([10, 10.2, 9.9], [12, 12.1, 11.9]);
    expect(result).toMatchObject({ status: 'within', rounds: 3 });
    expect(result.delta).toBeCloseTo(0.2);
  });

  it('does not fail when one round brings the cells within the budget of each other', () => {
    const lowFull = judge([10, 10, 10], [13, 13, 12.4]);
    const highNone = judge([10, 10, 10.5], [13, 13, 13]);
    expect(lowFull.status).toBe('noisy');
    expect(highNone.status).toBe('noisy');
  });

  it('fails rounds that vary a lot but are all over the budget', () => {
    const result = judge([10, 10, 14], [30, 20, 25]);
    expect(result.status).toBe('exceeded');
    expect(result.cv).toBeGreaterThan(0.1);
  });

  it('does not fail when either cell ran a single round', () => {
    expect(judge([10], [20])).toMatchObject({ status: 'noisy', rounds: 1 });
    expect(judge([10, 10, 10], [20])).toMatchObject({ status: 'noisy', rounds: 1 });
  });

  it('skips a budget whose cells did not run or have no usable baseline', () => {
    expect(judgeBudgets({}, [BUDGET])[0].status).toBe('skipped');
    expect(judgeBudgets({ trivial: { none: {} } }, [BUDGET])[0].status).toBe('skipped');
    expect(judge([0, 0, 0], [5, 5, 5]).status).toBe('skipped');
  });
});
