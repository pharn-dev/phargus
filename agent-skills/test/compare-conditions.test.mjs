import test from 'node:test';
import assert from 'node:assert/strict';
import { quality } from '../runtime/records.mjs';
import { summarizeEvents, compareSummaries } from '../runtime/summary.mjs';
import { sample, conditions } from './fixtures.mjs';

/** Two samples covering 2000 ms under the fixture conditions, with overrides. @param {Record<string, unknown>} declared */
async function measurement(declared) {
  async function* events() {
    yield { event: /** @type {const} */ ('sample'), data: sample(0) };
    yield { event: /** @type {const} */ ('sample'), data: sample(1000) };
  }
  const result = await summarizeEvents(events(), 'conditions-fixture', quality());
  result.conditions = { ...conditions, durationMs: 2000, ...declared };
  return result;
}

test('matching null and blank conditions on both sides are inconclusive', async () => {
  const invalid = { machine: null, concurrency: null, nodeVersion: null, workload: '' };
  const result = compareSummaries(await measurement(invalid), await measurement(invalid));
  assert.equal(result.comparable, false);
  assert.equal(result.verdict, 'inconclusive');
  assert.deepEqual(result.reasons, [
    'before: invalid condition: workload',
    'before: invalid condition: concurrency',
    'before: invalid condition: nodeVersion',
    'before: invalid condition: machine',
    'after: invalid condition: workload',
    'after: invalid condition: concurrency',
    'after: invalid condition: nodeVersion',
    'after: invalid condition: machine',
  ]);
});

for (const [key, value] of /** @type {[string, unknown][]} */ ([
  ['workload', '  '],
  ['concurrency', 1.5],
  ['requests', '100'],
  ['requests', -1],
  ['warmupMs', -1],
  ['nodeVersion', 24],
  ['machine', []],
  ['machine', {}],
  ['machine', { cpus: 2, memoryMb: null }],
  ['machine', { cpus: 2, memoryMb: '' }],
  ['windowMs', 0],
])) {
  test('an invalid ' + key + ' on one side names that side: ' + JSON.stringify(value), async () => {
    const result = compareSummaries(await measurement({}), await measurement({ [key]: value }));
    assert.equal(result.comparable, false);
    assert.deepEqual(result.reasons, [
      'after: invalid condition: ' + key,
      'different condition: ' + key,
    ]);
  });
}

test('matching valid conditions keep zero values and machine limits comparable', async () => {
  const valid = {
    warmupMs: 0,
    requests: 0,
    concurrency: 0,
    machine: { cpus: 2, memoryMb: 4096 },
  };
  const result = compareSummaries(await measurement(valid), await measurement(valid));
  assert.deepEqual(result.reasons, []);
  assert.equal(result.comparable, true);
  assert.equal(result.verdict, 'requires-goal-assessment');
});
