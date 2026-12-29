import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { quality } from '../runtime/records.mjs';
import { summarizeFile, compareSummaries, evidenceProblems } from '../runtime/summary.mjs';
import { capture } from '../runtime/capture.mjs';
import { sample, span, window, ndjson, conditions } from './fixtures.mjs';

const MISMATCH = 'event count differs from capture manifest';

/** @param {(directory: string) => Promise<void>} body */
async function inDirectory(body) {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-manifest-events-'));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Three regularly spaced samples, a 1 ms span and a 500 ms span that returns HTTP 500. @param {string} directory @param {string} name */
async function captured(directory, name) {
  const input = join(directory, `${name}.ndjson`);
  const conditionFile = join(directory, `${name}-conditions.json`);
  await writeFile(
    input,
    ndjson([
      sample(1000),
      sample(2000),
      sample(3000),
      span(1100, 1_000_000),
      span(1200, 500_000_000, { statusCode: 500 }),
    ]),
  );
  await writeFile(conditionFile, JSON.stringify(conditions));
  const run = await capture({ file: input, out: join(directory, name), conditions: conditionFile });
  assert.equal(run.manifest.events, 5);
  return run;
}

/** @param {{eventsPath: string, manifestPath: string}} run */
function summarize(run) {
  return summarizeFile(run.eventsPath, { manifest: run.manifestPath });
}

test('a capture missing its complete final line is not comparable', async () => {
  await inDirectory(async (directory) => {
    const before = await captured(directory, 'before');
    const after = await captured(directory, 'after');
    const lines = (await readFile(after.eventsPath, 'utf8')).trimEnd().split('\n');
    assert.equal(JSON.parse(lines[4]).data.statusCode, 500);
    await writeFile(after.eventsPath, lines.slice(0, 4).join('\n') + '\n');
    const afterSummary = await summarize(after);
    assert.deepEqual(afterSummary.quality.eventCountMismatch, { manifest: 5, read: 4 });
    const beforeSummary = await summarize(before);
    const result = compareSummaries(beforeSummary, afterSummary);
    assert.equal(result.comparable, false);
    assert.equal(result.verdict, 'inconclusive');
    assert.deepEqual(result.reasons, [`after: ${MISMATCH}`]);
    const swapped = compareSummaries(afterSummary, beforeSummary);
    assert.equal(swapped.comparable, false);
    assert.equal(swapped.verdict, 'inconclusive');
    assert.deepEqual(swapped.reasons, [`before: ${MISMATCH}`]);
  });
});

test('an intact capture matches its manifest and stays comparable', async () => {
  await inDirectory(async (directory) => {
    const before = await summarize(await captured(directory, 'before'));
    const after = await summarize(await captured(directory, 'after'));
    assert.equal(before.quality.eventCountMismatch, undefined);
    assert.equal(after.quality.eventCountMismatch, undefined);
    const result = compareSummaries(before, after);
    assert.equal(result.comparable, true, result.reasons.join());
  });
});

test('a window listing several errors counts as one event', async () => {
  await inDirectory(async (directory) => {
    const item = {
      timestamp: 1500,
      origin: 'handled',
      class: 'TypeError',
      frames: [],
      signature: 'sig',
    };
    const input = join(directory, 'windows.ndjson');
    await writeFile(
      input,
      ndjson([{ ...window(1000), errors: { count: 3, items: [item, item, item] } }, window(2000)]),
    );
    const run = await capture({ file: input, out: join(directory, 'run') });
    assert.equal(run.manifest.events, 2);
    const summary = await summarize(run);
    assert.equal(summary.counts.errors, 3);
    assert.equal(summary.quality.eventCountMismatch, undefined);
    assert(!evidenceProblems(summary).includes(MISMATCH));
  });
});

test('a manifest without an event count is accepted and a malformed count is refused', async () => {
  await inDirectory(async (directory) => {
    const input = join(directory, 'samples.ndjson');
    const manifestFile = join(directory, 'manifest.json');
    const malformedFile = join(directory, 'malformed.json');
    const manifest = { schemaVersion: 1, termination: 'eof', quality: quality() };
    await writeFile(input, ndjson([sample(1000), sample(2000)]));
    await writeFile(manifestFile, JSON.stringify(manifest));
    await writeFile(malformedFile, JSON.stringify({ ...manifest, events: '2' }));
    const summary = await summarizeFile(input, { manifest: manifestFile });
    assert.equal(summary.quality.eventCountMismatch, undefined);
    assert.deepEqual(evidenceProblems(summary), []);
    await assert.rejects(
      summarizeFile(input, { manifest: malformedFile }),
      /unsupported capture manifest/,
    );
  });
});

test('a read cut short by --max-events is truncated, not an event count mismatch', async () => {
  await inDirectory(async (directory) => {
    const { eventsPath, manifestPath: manifest } = await captured(directory, 'run');
    const capped = await summarizeFile(eventsPath, { manifest, maxEvents: 3 });
    assert.equal(capped.quality.eventCountMismatch, undefined);
    assert.deepEqual(evidenceProblems(capped), ['capture was truncated']);
    // A cap the file does not reach still reads it whole: a removed line is reported.
    const lines = (await readFile(eventsPath, 'utf8')).trimEnd().split('\n');
    await writeFile(eventsPath, lines.slice(0, 4).join('\n') + '\n');
    const removed = await summarizeFile(eventsPath, { manifest, maxEvents: 5 });
    assert.deepEqual(removed.quality.eventCountMismatch, { manifest: 5, read: 4 });
  });
});
