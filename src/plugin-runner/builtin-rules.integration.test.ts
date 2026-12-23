// CORE-1324: the bundled rules count adjacent windows as `--alert` does: a gap or a window without
// samples ends a run.
import { afterAll, describe, expect, it } from 'vitest';
import type { AggregatedWindow } from '../collector/index.js';
import { createPluginRunner, eventLoopLagRule, heapGrowthRule } from './index.js';

const runner = createPluginRunner();
afterAll(() => runner.close());

const MB = 1_000_000;

/** A 1 s window with only what the two rules read. */
function windowAt(start: number, max: number, heapUsedLast: number, count = 10): AggregatedWindow {
  return {
    start,
    end: start + 1000,
    count,
    eventLoop: { max },
    memory: { heapUsedLast },
  } as AggregatedWindow;
}

const high = (...starts: number[]) => starts.map((start) => windowAt(start, 200_000_000, 0));
const rising = (...starts: number[]) =>
  starts.map((start, i) => windowAt(start, 0, (100 + 10 * i) * MB));
const empty = windowAt(0, 0, 0, 0);

describe('bundled rules over windows that are not adjacent', { timeout: 30_000 }, () => {
  it.each([
    ['lag on both sides of a gap', eventLoopLagRule(), high(0, 1000, 9000, 10_000), []],
    [
      'lag for 3 windows after a gap',
      eventLoopLagRule(),
      high(0, 1000, 9000, 10_000, 11_000),
      [9000, 10_000, 11_000],
    ],
    ['heap rising across a gap', heapGrowthRule(), rising(0, 1000, 9000, 10_000), []],
    [
      'heap rising for 2 windows after one without samples',
      heapGrowthRule(),
      [empty, ...rising(1000, 2000)],
      [],
    ],
    [
      'heap rising for 3 windows after one without samples',
      heapGrowthRule(),
      [empty, ...rising(1000, 2000, 3000)],
      [1000, 2000, 3000],
    ],
  ])('%s', async (_what, rule, windows, expected) => {
    const result = await runner.run(rule.source, windows);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.findings.map((finding) => finding.windowStart)).toEqual(expected);
  });
});
