import { describe, expect, it } from 'vitest';
import { BUDGETS, judgeBudgets } from './budget.mjs';
import { spread } from './stats.mjs';

const BUDGET = { workload: 'trivial', variant: 'full', metric: 'cpuUsPerReq', maxDelta: 0.25 };

// CPU µs/req per round of the nightly run 50270911006 of 2026-12-18 (commit 647c487), which failed
// on runner noise.
const NIGHTLY_NONE = [26.706, 23.458, 23.423];
const NIGHTLY_FULL = [28.888, 30.255, 31.147];

function metric(median, cv, n = 3, { min = median, max = median } = {}) {
  return { median, min, max, cv, n };
}

function summary(base, full) {
  return { trivial: { none: { cpuUsPerReq: base }, full: { cpuUsPerReq: full } } };
}

/** Judge the trivial budget on the given rounds of each cell. */
function judgeRounds(none, full) {
  return judgeBudgets(summary(spread(none), spread(full)), [BUDGET])[0];
}

function raisedByHalf(rounds) {
  return rounds.map((value) => value * 1.5);
}

describe('judgeBudgets', () => {
  it('records the CPU budgets of full and observatory on trivial and of full on outbound at +25% and judges by them by default', () => {
    expect(BUDGETS).toEqual([
      BUDGET,
      { ...BUDGET, variant: 'observatory' },
      { ...BUDGET, workload: 'outbound' },
    ]);
    expect(judgeBudgets(summary(metric(10, 0), metric(13, 0)))[0].status).toBe('exceeded');
  });

  it('passes a delta within the budget', () => {
    const [result] = judgeBudgets(summary(metric(10, 0.02), metric(12, 0.02)), [BUDGET]);
    expect(result).toMatchObject({ status: 'within', cv: 0.02, rounds: 3 });
    expect(result.delta).toBeCloseTo(0.2);
  });

  it('fails a delta over the budget when every full round is that far over every none round', () => {
    const [result] = judgeBudgets(summary(metric(10, 0.05), metric(13, 0.09)), [BUDGET]);
    expect(result).toMatchObject({ status: 'exceeded', cv: 0.09 });
    expect(result.delta).toBeCloseTo(0.3);
  });

  it('does not fail a delta over the budget when one round of either cell is close to the other', () => {
    const highNone = metric(10, 0.1, 3, { max: 11 });
    const lowFull = metric(13, 0.3, 3, { min: 12 });
    const noisyBase = judgeBudgets(summary(highNone, metric(13, 0.01)), [BUDGET]);
    const noisyFull = judgeBudgets(summary(metric(10, 0.01), lowFull), [BUDGET]);
    expect(noisyBase[0].status).toBe('noisy');
    expect(noisyFull[0].status).toBe('noisy');
  });

  it('does not fail a single round, which says nothing about variance', () => {
    const [result] = judgeBudgets(summary(metric(10, 0, 1), metric(20, 0, 1)), [BUDGET]);
    expect(result).toMatchObject({ status: 'noisy', rounds: 1 });
  });

  it('skips a budget whose cells did not run or have no usable baseline', () => {
    expect(judgeBudgets({}, [BUDGET])[0].status).toBe('skipped');
    expect(judgeBudgets({ trivial: { none: {} } }, [BUDGET])[0].status).toBe('skipped');
    expect(judgeBudgets(summary(metric(0, 0), metric(5, 0)), [BUDGET])[0].status).toBe('skipped');
  });
});

describe('judgeBudgets on the rounds of a run', () => {
  it('does not fail the nightly run of 2026-12-18, whose rounds are close together', () => {
    const result = judgeRounds(NIGHTLY_NONE, NIGHTLY_FULL);
    expect(result).toMatchObject({ status: 'noisy', rounds: 3 });
    expect(result.delta).toBeCloseTo(0.29, 2);
    expect(result.lowestDelta).toBeCloseTo(0.082, 3);
    // Under the former 10% limit on the coefficient of variation, so the old rule failed the run.
    expect(result.cv).toBeLessThan(0.1);
  });

  it('fails a planted +50% at the runner noise of that night', () => {
    const overNone = judgeRounds(NIGHTLY_NONE, raisedByHalf(NIGHTLY_NONE));
    expect(overNone.status).toBe('exceeded');
    expect(overNone.lowestDelta).toBeCloseTo(0.316, 3);

    const overFull = judgeRounds(NIGHTLY_NONE, raisedByHalf(NIGHTLY_FULL));
    expect(overFull.status).toBe('exceeded');
    expect(overFull.lowestDelta).toBeCloseTo(0.623, 3);
  });

  it('fails rounds that vary a lot but stay over the budget', () => {
    const result = judgeRounds([10, 10, 14], [30, 20, 25]);
    expect(result.status).toBe('exceeded');
    expect(result.cv).toBeGreaterThan(0.1);
  });

  it('does not fail when only one of the cells ran a single round', () => {
    expect(judgeRounds([10], [20, 20, 20])).toMatchObject({ status: 'noisy', rounds: 1 });
    expect(judgeRounds([10, 10, 10], [20])).toMatchObject({ status: 'noisy', rounds: 1 });
  });
});
