import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRecord, quality } from '../runtime/records.mjs';
import { summarizeEvents, compareSummaries, evidenceProblems } from '../runtime/summary.mjs';
import { sample, conditions } from './fixtures.mjs';

const MIXED = 'samples from more than one process';

/**
 * One raw sample per entry, stamped 1000, 2000, 3000 ms and so on, with zero dropped counters;
 * undefined writes no pid, as an older agent did. Declares the fixture conditions.
 * @param {(number | undefined)[]} pids
 */
async function recording(pids) {
  async function* events() {
    for (const [index, pid] of pids.entries()) {
      const record = parseRecord(sample((index + 1) * 1000, pid === undefined ? {} : { pid }));
      assert(record, 'fixtures must be valid Pharn Node Diagnostics events');
      yield record;
    }
  }
  const summary = await summarizeEvents(events(), 'mixed-process-fixture', quality());
  summary.conditions = { ...conditions };
  return summary;
}

test('a restart without a counter decrease makes compare inconclusive', async () => {
  const restarted = await recording([1, 1, 2]);
  const single = await recording([3, 3, 3]);
  assert.deepEqual(restarted.pids, [1, 2]);
  assert.equal(restarted.quality.loss.resets, 0);
  assert.equal(restarted.quality.gaps, 0);
  const result = compareSummaries(restarted, single);
  assert.equal(result.comparable, false);
  assert.equal(result.verdict, 'inconclusive');
  assert.deepEqual(result.reasons, ['before: ' + MIXED]);
  assert.deepEqual(compareSummaries(single, restarted).reasons, ['after: ' + MIXED]);
});

test('before and after from different single processes stay comparable', async () => {
  const before = await recording([1, 1, 1]);
  const after = await recording([2, 2, 2]);
  assert.deepEqual(before.pids, [1]);
  assert.deepEqual(after.pids, [2]);
  const result = compareSummaries(before, after);
  assert.equal(result.comparable, true);
  assert.deepEqual(result.reasons, []);
});

test('samples without a pid, from an older agent, list no process', async () => {
  const older = await recording([undefined, undefined, undefined]);
  const partly = await recording([1, undefined, 1]);
  assert.deepEqual(older.pids, []);
  assert.deepEqual(partly.pids, [1]);
  assert.equal(compareSummaries(older, partly).comparable, true);
});

test('a summary lists the first 100 sample pids', async () => {
  const pids = Array.from({ length: 101 }, (_, index) => index + 1);
  const summary = await recording(pids);
  assert.deepEqual(summary.pids, pids.slice(0, 100));
  assert(evidenceProblems(summary).includes(MIXED));
});
