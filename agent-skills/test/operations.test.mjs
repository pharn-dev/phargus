import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, rename, truncate, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, readWindows, replayRules, tail } from '../runtime/operations.mjs';
import { quality, lines, spacingTracker, collectorAccepts } from '../runtime/records.mjs';
import { window, sample, span, header, errorRecord, ndjson } from './fixtures.mjs';

test('collect rejects bad --alerts and --sinks before resolving Pharn Node Diagnostics or arming a timer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const sinks = join(directory, 'sinks.json');
    const alerts = join(directory, 'alerts.json');
    await writeFile(sinks, JSON.stringify([{ type: 'stdout' }]));
    await writeFile(alerts, '{not json');
    // The project does not exist: reaching resolvePharnNodeDiagnostics would fail with a different error.
    const project = join(directory, 'missing-project');
    const base = { project, file: join(directory, 'events.ndjson'), durationMs: 600_000 };
    await assert.rejects(collect({ ...base, sinks }), /type must be file or webhook/);
    await assert.rejects(collect({ ...base, alerts }), SyntaxError);
    // A leaked 10-minute timer would keep this test file from exiting.
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('replayRules validates --mode before resolving Pharn Node Diagnostics or reading input', async () => {
  await assert.rejects(
    replayRules({
      project: '/nonexistent/pharn-node-diagnostics-project',
      file: '/nonexistent/events.ndjson',
      mode: 'bogus',
      rules: '/nonexistent/rules.json',
    }),
    /--mode must be alerts or sandbox/,
  );
});

// The window path never calls the collector module, so a stand-in is enough.
const noCollector = /** @type {import('../runtime/types.js').CollectorModule} */ (
  /** @type {unknown} */ ({})
);

test('readWindows fills the caller quality record: one hole between windows is one gap', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const file = join(directory, 'windows.ndjson');
    const starts = [0, 1000, 5000, 6000];
    await writeFile(
      file,
      ndjson(starts.map((start) => ({ event: 'window', data: window(start) }))),
    );
    const status = quality();
    const windows = await readWindows(file, noCollector, 1000, 10_000, 1000, status);
    assert.deepEqual(
      windows.map((entry) => entry.start),
      starts,
    );
    assert.equal(status.gaps, 1);
    assert.equal(status.loss.known, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rule replay refusal names its cause: invalid lines or the event cap', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const invalid = join(directory, 'invalid.ndjson');
    await writeFile(invalid, ndjson([{ event: 'window', data: window(0) }]) + 'app started\n');
    await assert.rejects(readWindows(invalid, noCollector, 1000), (error) => {
      assert(error instanceof Error);
      assert.match(error.message, /^rule replay requires valid, untruncated input: /);
      assert.match(error.message, /1 invalid lines \(rules does not apply --allow-logs\)/);
      assert.doesNotMatch(error.message, /--max-events/);
      return true;
    });
    const capped = join(directory, 'capped.ndjson');
    const starts = [0, 1000, 2000];
    await writeFile(
      capped,
      ndjson(starts.map((start) => ({ event: 'window', data: window(start) }))),
    );
    await assert.rejects(readWindows(capped, noCollector, 1000, 2), (error) => {
      assert(error instanceof Error);
      assert.match(error.message, /the 2-event cap was reached \(raise it with --max-events\)/);
      assert.doesNotMatch(error.message, /invalid lines/);
      return true;
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('readWindows aggregates raw headers, samples and errors through createCollector + subscribe', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const file = join(directory, 'raw.ndjson');
    await writeFile(file, ndjson([header(), sample(1000), errorRecord(1200), sample(2000)]));
    /** @type {unknown[]} */ const consumed = [];
    let closed = false;
    let unsubscribed = false;
    const stubCollector = /** @type {import('../runtime/types.js').CollectorModule} */ (
      /** @type {unknown} */ ({
        createCollector() {
          /** @type {((w: import('../runtime/types.js').Window) => void) | undefined} */
          let onWindow;
          return {
            /** @param {import('../runtime/types.js').CollectorListener} listener */
            subscribe(listener) {
              onWindow = listener.window;
              return () => {
                unsubscribed = true;
              };
            },
            /** @param {AsyncIterable<unknown>} source */
            async consume(source) {
              for await (const item of source) consumed.push(item);
              onWindow?.(window(1000));
              onWindow?.(window(2000));
            },
            async close() {
              closed = true;
            },
          };
        },
      })
    );
    const status = quality();
    const windows = await readWindows(file, stubCollector, 1000, 10_000, 1000, status);
    assert.equal(windows.length, 2);
    assert.equal(consumed.length, 4);
    assert.equal(unsubscribed, true);
    assert.equal(closed, true);
    assert.equal(status.invalidRecords, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('readWindows refuses a replay when the collector skipped records', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const file = join(directory, 'two-processes.ndjson');
    await writeFile(
      file,
      ndjson([
        header(),
        sample(1000, { pid: 1234 }),
        header({ pid: 99 }),
        sample(2000, { pid: 99 }),
      ]),
    );
    let closed = false;
    const skipping = /** @type {import('../runtime/types.js').CollectorModule} */ (
      /** @type {unknown} */ ({
        /** @param {{onIgnored?: (record: unknown, reason: import('../runtime/types.js').IgnoredReason) => void}} options */
        createCollector(options) {
          /** @type {((w: import('../runtime/types.js').Window) => void) | undefined} */
          let onWindow;
          return {
            /** @param {import('../runtime/types.js').CollectorListener} listener */
            subscribe(listener) {
              onWindow = listener.window;
              return () => {};
            },
            /** @param {AsyncIterable<{pid?: number}>} source */
            async consume(source) {
              // Like Pharn Node Diagnostics 0.3: follow the first pid and skip the other process's records.
              for await (const item of source)
                if (item.pid === 99) options.onIgnored?.(item, 'other-process');
              onWindow?.(window(1000));
            },
            async close() {
              closed = true;
            },
          };
        },
      })
    );
    await assert.rejects(readWindows(file, skipping, 1000), (error) => {
      assert(error instanceof Error);
      assert.match(
        error.message,
        /^rule replay requires records the collector uses: it skipped 2 other-process /,
      );
      assert.match(error.message, /replay one process at a time/);
      return true;
    });
    assert.equal(closed, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * Read lines from tail() until `count` arrived, running `step` after each line.
 * @param {string} file @param {number} count @param {(line: string | null, index: number) => Promise<void>} step
 */
async function tailLines(file, count, step) {
  const controller = new AbortController();
  /** @type {(string | null)[]} */ const seen = [];
  try {
    for await (const line of lines(tail(file, controller.signal))) {
      seen.push(line);
      await step(line, seen.length);
      if (seen.length === count) break;
    }
  } finally {
    controller.abort();
  }
  return seen;
}

test('tail follows the agent rotation: it finishes <file>.1, then reads the new file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const file = join(directory, 'raw.ndjson');
    await writeFile(file, 'one\ntwo\n');
    const seen = await tailLines(file, 4, async (_line, index) => {
      if (index !== 1) return;
      // The agent writes the last line, renames the full file, then opens a new one.
      await appendFile(file, 'three\n');
      await rename(file, file + '.1');
      await writeFile(file, 'four\n');
    });
    assert.deepEqual(seen, ['one', 'two', 'three', 'four']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('tail fails on a truncated file and on a rotation it could not read', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const truncated = join(directory, 'truncated.ndjson');
    await writeFile(truncated, 'one\ntwo\n');
    await assert.rejects(
      tailLines(truncated, 3, async (_line, index) => {
        if (index === 2) await truncate(truncated, 0);
      }),
      /NDJSON input was truncated; start a new collection/,
    );
    const rotated = join(directory, 'rotated.ndjson');
    await writeFile(rotated, 'one\n');
    await assert.rejects(
      tailLines(rotated, 2, async () => {
        // Two rotations: the file read so far is no longer <file>.1, so a file was skipped.
        await rename(rotated, rotated + '.1');
        await writeFile(rotated, 'two\n');
        await rename(rotated, rotated + '.1');
        await writeFile(rotated, 'three\n');
      }),
      /NDJSON input rotated again before it was read; start a new collection/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('tail fails on a file truncated and then rotated', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const file = join(directory, 'raw.ndjson');
    await writeFile(file, 'one\ntwo\n');
    await assert.rejects(
      tailLines(file, 3, async (_line, index) => {
        if (index !== 2) return;
        // Records past the read offset are gone before the rename: switching would hide that.
        await truncate(file, 0);
        await rename(file, file + '.1');
        await writeFile(file, 'three\n');
      }),
      /NDJSON input was truncated; start a new collection/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  'tail fails when the file is missing and <file>.1 is another file',
  { timeout: 10_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
    try {
      const file = join(directory, 'raw.ndjson');
      await writeFile(file, 'one\n');
      await assert.rejects(
        tailLines(file, 2, async () => {
          // Two rotations, and the agent could not open a new file after the second.
          await rename(file, file + '.1');
          await writeFile(file, 'two\n');
          await rename(file, file + '.1');
        }),
        /NDJSON input rotated again before it was read; start a new collection/,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('readWindows replays raw errors without samples; headers alone open no window', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    /** @type {unknown[]} */ const consumed = [];
    const collector = /** @type {import('../runtime/types.js').CollectorModule} */ (
      /** @type {unknown} */ ({
        createCollector() {
          /** @type {((w: import('../runtime/types.js').Window) => void) | undefined} */
          let onWindow;
          return {
            /** @param {import('../runtime/types.js').CollectorListener} listener */
            subscribe(listener) {
              onWindow = listener.window;
              return () => {};
            },
            /** @param {AsyncIterable<unknown>} source */
            async consume(source) {
              for await (const item of source) consumed.push(item);
              // As Pharn Node Diagnostics 0.3.1 does: an error alone opens a window holding no samples.
              if (consumed.length) onWindow?.({ ...window(1000), count: 0 });
            },
            async close() {},
          };
        },
      })
    );
    const errors = join(directory, 'errors.ndjson');
    await writeFile(errors, ndjson([header(), errorRecord(1200)]));
    assert.equal((await readWindows(errors, collector, 1000)).length, 1);
    assert.equal(consumed.length, 2);
    const headers = join(directory, 'headers.ndjson');
    await writeFile(headers, ndjson([header()]));
    await assert.rejects(readWindows(headers, collector, 1000), /no windows available/);
    assert.equal(consumed.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('tail fails when the followed file is removed', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const file = join(directory, 'raw.ndjson');
    await writeFile(file, 'one\n');
    await assert.rejects(
      tailLines(file, 2, async () => {
        await rm(file);
      }),
      /NDJSON input was removed; start a new collection/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  'tail fails when the followed file is replaced without a rotation',
  { timeout: 10_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
    try {
      const file = join(directory, 'raw.ndjson');
      await writeFile(file, 'one\n');
      await assert.rejects(
        tailLines(file, 2, async () => {
          // Deleted and written again, as a restart with rotation off does: no <file>.1.
          await rm(file);
          await writeFile(file, 'two\n');
        }),
        /NDJSON input was replaced by another file, not rotated; start a new collection/,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('readWindows refuses raw errors next to aggregated windows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const file = join(directory, 'mixed.ndjson');
    await writeFile(
      file,
      ndjson([{ event: 'window', data: window(0) }, errorRecord(500), window(1000)]),
    );
    await assert.rejects(
      readWindows(file, noCollector, 1000),
      /rule replay cannot combine raw errors with already aggregated windows/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('readWindows reports the observed spacing of raw samples', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-ops-'));
  try {
    const collector = /** @type {import('../runtime/types.js').CollectorModule} */ (
      /** @type {unknown} */ ({
        createCollector() {
          /** @type {((w: import('../runtime/types.js').Window) => void) | undefined} */
          let onWindow;
          return {
            /** @param {import('../runtime/types.js').CollectorListener} listener */
            subscribe(listener) {
              onWindow = listener.window;
              return () => {};
            },
            /** @param {AsyncIterable<unknown>} source */
            async consume(source) {
              for await (const item of source) void item;
              onWindow?.(window(0));
            },
            async close() {},
          };
        },
      })
    );
    const file = join(directory, 'samples.ndjson');
    await writeFile(file, ndjson([5000, 10_000, 15_000, 20_000].map((at) => sample(at))));
    const status = quality();
    const spacing = spacingTracker();
    await readWindows(file, collector, 5000, 10_000, 1000, status, spacing);
    // Judged at the default 1000 ms, every sample is late: the spacing shows why.
    assert.equal(spacing.observedIntervalMs(), 5000);
    assert.equal(status.gaps, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * A project with a stand-in Pharn Node Diagnostics package whose collector and dashboard record what collect
 * hands them; the collector reports an ignored reason no 0.4.0 release names.
 */
async function fakeProject() {
  const project = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-collect-'));
  const root = join(project, 'node_modules', 'pharn-node-diagnostics');
  await mkdir(root, { recursive: true });
  await writeFile(join(project, 'package.json'), '{}');
  await writeFile(
    join(root, 'collector.cjs'),
    `exports.createCollector = (options) => {
  const empty = { snapshot: () => [] };
  return {
    windows: empty,
    spans: empty,
    alerts: empty,
    async consume(source) {
      for await (const record of source)
        if (record.pid === 99) options.onIgnored(record, 'other-process');
      options.onIgnored({}, 'future-reason');
    },
    async close() {},
  };
};
exports.createAlertEvaluator = () => {};
`,
  );
  await writeFile(
    join(root, 'dashboard.cjs'),
    `exports.createDashboardServer = async () => ({ url: 'http://127.0.0.1:0', async close() {} });\n`,
  );
  await writeFile(join(root, 'other.cjs'), '');
  const exports = Object.fromEntries(
    ['agent', 'analyzer', 'plugin-runner', 'otel'].map((name) => ['./' + name, './other.cjs']),
  );
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'pharn-node-diagnostics',
      version: '0.10.0',
      exports: {
        ...exports,
        './collector': './collector.cjs',
        './dashboard': './dashboard.cjs',
        './package.json': './package.json',
      },
    }),
  );
  return project;
}

test('only the first 1,000 samples, repeated timestamps included, set the observed spacing', () => {
  /** @param {ReturnType<typeof spacingTracker>} tracker @param {number} at */
  const add = (tracker, at) =>
    tracker.add(
      /** @type {import('../runtime/types.js').Event} */ ({ event: 'sample', data: sample(at) }),
    );
  const tracker = spacingTracker();
  let at = 0;
  add(tracker, at);
  for (let i = 0; i < 499; i += 1) add(tracker, (at += 1000));
  for (let i = 0; i < 500; i += 1) add(tracker, (at += 2000));
  assert.equal(tracker.observedIntervalMs(), 2000);
  add(tracker, at + 1000);
  assert.equal(tracker.observedIntervalMs(), 2000);

  // A repeated timestamp adds no spacing but is one of the 1,000 samples.
  const repeated = spacingTracker();
  add(repeated, 0);
  for (let i = 1; i < 1000; i += 1) add(repeated, 0);
  add(repeated, 1000);
  assert.equal(repeated.observedIntervalMs(), null);
});

test('a record the collector rejects never picks the process collect follows', async () => {
  const project = await fakeProject();
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const file = join(project, 'raw.ndjson');
    const future = Date.now() + 2 * 24 * 60 * 60 * 1000;
    // pid 99's records come first but the collector rejects them (malformed), so it follows 1234.
    await writeFile(
      file,
      ndjson([
        sample(future, { pid: 99 }),
        errorRecord(5000, { pid: 99, class: '' }),
        ...[5000, 10_000, 15_000].map((at) => sample(at, { pid: 1234 })),
      ]),
    );
    const result = await collect({ project, file, durationMs: 50, intervalMs: 5000 });
    assert.equal(result.quality.gaps, 0);
    assert.equal(result.sampling.observedIntervalMs, 5000);
  } finally {
    process.stderr.write = write;
    await rm(project, { recursive: true, force: true });
  }
});

test('a span picks the process collect follows, as it does in the collector', async () => {
  const project = await fakeProject();
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const file = join(project, 'raw.ndjson');
    // The span of pid 99 comes first, so the collector follows 99 and skips the samples of 1234.
    await writeFile(
      file,
      ndjson([
        span(4000, 1_000_000, { pid: 99 }),
        ...[5000, 10_000, 15_000].map((at) => sample(at, { pid: 1234 })),
      ]),
    );
    const result = await collect({ project, file, durationMs: 50, intervalMs: 5000 });
    // Nothing of pid 1234 is judged: no spacing was observed and its loss counters stay unknown.
    assert.equal(result.sampling.observedIntervalMs, null);
    assert.equal(result.quality.loss.known, false);
    assert.equal(result.quality.gaps, 0);
  } finally {
    process.stderr.write = write;
    await rm(project, { recursive: true, force: true });
  }
});

test('collectorAccepts follows the bounds of Pharn Node Diagnostics 0.4.0 record guard', () => {
  const now = 1_000_000;
  const day = 24 * 60 * 60 * 1000;
  /** @param {Record<string, unknown>} data */
  const error = (data) =>
    collectorAccepts(
      /** @type {import('../runtime/types.js').Event} */ ({
        event: 'error',
        data: errorRecord(now, data),
      }),
      now,
    );
  /** @param {number} at */
  const atTime = (at) =>
    collectorAccepts(
      /** @type {import('../runtime/types.js').Event} */ ({ event: 'sample', data: sample(at) }),
      now,
    );
  assert.equal(atTime(now + day), true);
  assert.equal(atTime(now + day + 1), false);
  assert.equal(error({}), true);
  assert.equal(error({ code: 'ECONNRESET', traceId: 'a'.repeat(32) }), true);
  assert.equal(error({ timestamp: now + day + 1 }), false);
  assert.equal(error({ class: '' }), false);
  assert.equal(error({ code: 'not a code' }), false);
  assert.equal(error({ traceId: 'A'.repeat(32) }), false);
  assert.equal(collectorAccepts({ event: 'header', data: { type: 'header', pid: 1 } }, now), true);
});

test('collect judges quality for the followed process only and counts any ignored reason', async () => {
  const project = await fakeProject();
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const file = join(project, 'raw.ndjson');
    // Two processes on one stream, each sampling every 5000 ms, interleaved.
    await writeFile(
      file,
      ndjson([
        header(),
        header({ pid: 99 }),
        ...[5000, 10_000, 15_000].flatMap((at) => [
          sample(at, { pid: 1234 }),
          sample(at + 2500, { pid: 99, dropped: { samples: 0, spans: 0 } }),
        ]),
      ]),
    );
    const result = await collect({ project, file, durationMs: 50, intervalMs: 5000 });
    assert.equal(result.quality.gaps, 0);
    assert.equal(result.quality.loss.resets, 0);
    assert.equal(result.ignoredRecords['other-process'], 4);
    assert.equal(/** @type {Record<string, number>} */ (result.ignoredRecords)['future-reason'], 1);
    assert.deepEqual(result.sampling, {
      intervalMs: 5000,
      source: 'flag',
      observedIntervalMs: 5000,
    });
  } finally {
    process.stderr.write = write;
    await rm(project, { recursive: true, force: true });
  }
});
