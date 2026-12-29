import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileEvents, quality } from '../runtime/records.mjs';

const RECORDS = 250_000;
const HEADER = JSON.stringify({ type: 'header', pid: 1 }) + '\n';
const recordsUrl = new URL('../runtime/records.mjs', import.meta.url).href;

let directory = '';
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-file-events-'));
});
test.after(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** @param {string} file @param {AbortSignal} signal */
async function read(file, signal) {
  const records = [];
  for await (const record of fileEvents(file, quality(), { signal })) records.push(record);
  return records;
}

test('a read with a signal finishes 250,000 records with a 32 MB heap', async () => {
  const file = join(directory, 'headers.ndjson');
  await writeFile(file, HEADER.repeat(RECORDS));
  // Racing every line against one pending abort promise held about 100 MiB here (CORE-1256).
  const script = [
    `import { fileEvents, quality } from ${JSON.stringify(recordsUrl)};`,
    'const { signal } = new AbortController();',
    'let count = 0;',
    'for await (const _ of fileEvents(process.argv[1], quality(), { signal })) count += 1;',
    'process.stdout.write(String(count));',
  ].join('\n');
  const result = spawnSync(
    process.execPath,
    ['--max-old-space-size=32', '--input-type=module', '--eval', script, file],
    { encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(
    result.status,
    0,
    `exit ${result.status} signal ${result.signal}: ${result.stderr.slice(-2000)}`,
  );
  assert.equal(result.stdout, String(RECORDS));
});

test('a read removes its abort listener when it ends, fails or is aborted', async () => {
  const file = join(directory, 'two.ndjson');
  await writeFile(file, HEADER.repeat(2));
  const controller = new AbortController();
  const { signal } = controller;
  assert.equal((await read(file, signal)).length, 2);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  await assert.rejects(read(join(directory, 'missing.ndjson'), signal), { code: 'ENOENT' });
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  // An abort while the caller holds a record ends the read quietly after that record.
  const received = [];
  for await (const record of fileEvents(file, quality(), { signal })) {
    received.push(record);
    controller.abort();
  }
  assert.equal(received.length, 1);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  // An already aborted signal reads nothing and does not throw.
  assert.deepEqual(await read(file, signal), []);
});

test('an already aborted read of a missing file ends quietly', async () => {
  assert.deepEqual(await read(join(directory, 'missing.ndjson'), AbortSignal.abort()), []);
  // A stream opened anyway reports ENOENT a turn later with no listener; let it surface here.
  await setImmediate();
});
