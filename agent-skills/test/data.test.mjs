import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRecord, quality, fileEvents, lines, classifyLine } from '../runtime/records.mjs';
import {
  summarizeEvents,
  summarizeFile,
  compareSummaries,
  evidenceProblems,
  percentage,
} from '../runtime/summary.mjs';
import {
  sample,
  span,
  window,
  header,
  errorRecord,
  ndjson,
  conditions,
  newSinceCommitAlert,
  regressionReport,
} from './fixtures.mjs';

const cli = fileURLToPath(new URL('../runtime/pharn-node-diagnostics.mjs', import.meta.url));

test('validates every supported record and retains cumulative loss counters', () => {
  assert.equal(parseRecord(sample(0))?.event, 'sample');
  assert.equal(parseRecord(span(0))?.event, 'span');
  assert.equal(parseRecord(window(0))?.event, 'window');
  assert.equal(parseRecord(header())?.event, 'header');
  assert.equal(parseRecord(errorRecord(1000))?.event, 'error');
  assert.equal(parseRecord({ event: 'window', data: window(0) })?.event, 'window');
  assert.equal(parseRecord({ ...window(0), end: 0 }), null);
  assert.equal(parseRecord({ ...sample(0), dropped: { samples: -1, spans: 0 } }), null);
  assert.equal(parseRecord({ ...sample(0), dropped: { samples: 0, spans: 0, errors: -1 } }), null);
  assert.equal(parseRecord({ ...sample(0), eventLoop: { max: '100 ms' } }), null);
  assert.equal(parseRecord({ type: 'header', pid: 'bad' }), null);
  assert.equal(
    parseRecord({
      type: 'error',
      pid: 1,
      timestamp: 1000,
      origin: 'other',
      class: 'Error',
      frames: [],
    }),
    null,
  );
});

test('preserves nanoseconds, max-of-sample-p99 and observed request percentiles', async () => {
  // Samples stamped 1000 and 2000 measured 0 to 2000, which contains both spans.
  const raw = [
    sample(1000, {
      eventLoop: { min: 1, max: 100_000_000, mean: 10_000_000, p50: 5_000_000, p99: 10_000_000 },
    }),
    sample(2000),
    span(0, 10_000_000),
    span(1000, 90_000_000),
  ];
  async function* events() {
    for (const value of raw) {
      const record = parseRecord(value);
      assert(record);
      yield record;
    }
  }
  const result = await summarizeEvents(events(), 'fixture', quality());
  assert.equal(result.metrics.eventLoopMaxNs, 100_000_000);
  assert.equal(result.metrics.maxSampleP99Ns, 50_000_000);
  assert.equal(result.metrics.observedRequestP99Ns, 90_000_000);
  assert.equal(result.metrics.gcTotalPauseNs, 4_000_000);
  assert.equal(result.hotspots[0].events, 2);
  assert.equal(result.quality.loss.known, true);
});

test('tracks gaps and counter reset as separate evidence problems', async () => {
  const raw = [
    sample(0, { dropped: { samples: 10, spans: 20 } }),
    sample(1000, { dropped: { samples: 12, spans: 23 } }),
    // Counters restarted: records dropped since the restart (4, 5) still count as loss.
    sample(3000, { dropped: { samples: 4, spans: 5 } }),
    sample(4000, { dropped: { samples: 5, spans: 7 } }),
  ];
  async function* events() {
    for (const value of raw) {
      const record = parseRecord(value);
      assert(record);
      yield record;
    }
  }
  const result = await summarizeEvents(events(), 'fixture', quality());
  assert.deepEqual(result.quality.loss.initial, { samples: 10, spans: 20 });
  assert.deepEqual(result.quality.loss.delta, { samples: 2 + 4 + 1, spans: 3 + 5 + 2 });
  assert.equal(result.quality.loss.resets, 1);
  assert.equal(result.quality.gaps, 1);
});

test('SSE/persisted windows never invent loss counters or external memory', async () => {
  async function* events() {
    yield { event: /** @type {const} */ ('window'), data: window(0) };
  }
  const result = await summarizeEvents(events(), 'SSE', quality());
  assert.equal(result.quality.loss.known, false);
  assert.equal(result.metrics.externalMaxBytes, null);
  assert.deepEqual(result.hotspots, []);
  assert(compareSummaries(result, result).reasons.includes('before: record loss is unknown'));
});

test('reports corrupt data, allows explicit unrelated logs, and marks event limits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-data-'));
  try {
    const path = join(directory, 'input.ndjson');
    await writeFile(
      path,
      'application started\n' +
        JSON.stringify({ timestamp: 10 }) +
        '\n' +
        ndjson([sample(0), sample(1000)]),
    );
    const status = quality();
    const received = [];
    for await (const record of fileEvents(path, status, { allowLogs: true, maxEvents: 1 }))
      received.push(record);
    assert.equal(received.length, 1);
    assert.equal(status.ignoredLogs, 1);
    assert.equal(status.invalidRecords, 1);
    assert.equal(status.truncated, true);
    const empty = join(directory, 'empty.ndjson');
    await writeFile(empty, '');
    const result = await summarizeFile(empty);
    assert.equal(result.period.startMs, null);
    assert.equal(result.metrics.eventLoopMeanNs, null);
    assert.equal(compareSummaries(result, result).verdict, 'inconclusive');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/** @param {(dir: string) => Promise<void>} run */
async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-data-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const sixSamples = [0, 1000, 2000, 3000, 4000, 5000].map((timestamp) => sample(timestamp));
const bom = String.fromCharCode(0xfeff);

/** @param {(string | Buffer)[]} chunks */
async function* stream(chunks) {
  yield* chunks;
}

test('a byte order mark does not cost the first record', async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, 'bom.ndjson');
    await writeFile(path, bom + ndjson(sixSamples));
    const result = await summarizeFile(path);
    assert.equal(result.counts.samples, 6);
    assert.equal(result.quality.invalidRecords, 0);
    // The first sample, stamped at 0, covers the interval (-1000, 0].
    assert.equal(result.period.startMs, -1000);
    // The mark is dropped even when it arrives split across chunks.
    const bytes = [...Buffer.from(bom + '{"a":1}\n')].map((byte) => Buffer.from([byte]));
    const received = [];
    for await (const line of lines(stream(bytes))) received.push(line);
    assert.deepEqual(received, ['{"a":1}']);
  });
});

test('a line over 1 MiB counts as one invalid record and reading continues', async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, 'hugeline.ndjson');
    const huge = JSON.stringify({ timestamp: 3, note: 'x'.repeat(1024 * 1024 + 10) });
    await writeFile(
      path,
      ndjson(sixSamples.slice(0, 3)) + huge + '\n' + ndjson(sixSamples.slice(3)),
    );
    const result = await summarizeFile(path);
    assert.equal(result.counts.samples, 6);
    assert.equal(result.quality.invalidRecords, 1);
    const output = execFileSync(process.execPath, [cli, 'summarize', '--file', path], {
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(output).quality.invalidRecords, 1);
    // A final oversized line without a newline is reported too.
    const received = [];
    const tail = ['{"a":1}\n', 'y'.repeat(700_000), 'y'.repeat(700_000)];
    for await (const line of lines(stream(tail))) received.push(line);
    assert.deepEqual(received, ['{"a":1}', null]);
  });
});

test('allowed structured logs are logs; malformed Pharn Node Diagnostics records stay invalid', async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, 'logs.ndjson');
    const logs = [
      { level: 'info', message: 'listening', timestamp: '2026-11-24T10:00:00.000Z' },
      { level: 30, time: 1764000000000, pid: 1, hostname: 'app', msg: 'request completed' },
      { type: 'http', msg: 'GET /' },
    ];
    await writeFile(
      path,
      ndjson([sixSamples[0], ...logs, sixSamples[1]]) +
        JSON.stringify(sixSamples[2]).slice(0, 40) +
        '\n' +
        JSON.stringify({ timestamp: 10 }) +
        '\n' +
        ndjson([sixSamples[3]]),
    );
    const allowed = await summarizeFile(path, { allowLogs: true });
    assert.equal(allowed.counts.samples, 3);
    assert.equal(allowed.quality.ignoredLogs, 3);
    assert.equal(allowed.quality.invalidRecords, 2);
    // Without --allow-logs every non-record line is invalid, as before.
    const strict = await summarizeFile(path);
    assert.equal(strict.quality.ignoredLogs, 0);
    assert.equal(strict.quality.invalidRecords, 5);
    for (const shaped of [
      { eventLoop: {} },
      { type: 'span' },
      { type: 'header', pid: -1 },
      { type: 'header', commitIgnored: 1 },
      { type: 'error', timestamp: 1000 },
      { type: 'error', origin: 'handled' },
      { type: 'error', frames: [] },
      { start: 1 },
      { ruleId: 'r' },
      { event: 'window', data: {} },
    ])
      assert.equal(classifyLine(JSON.stringify(shaped)).kind, 'invalid');
    for (const log of [
      { event: 'login', data: {} },
      { start: 'now' },
      [1],
      // Application logs use "error" and "header" as types too.
      { type: 'error', msg: 'database unavailable', origin: 'db' },
      { type: 'header', title: 'Welcome' },
    ])
      assert.equal(classifyLine(JSON.stringify(log)).kind, 'log');
  });
});

test('comparison requires matching recorded conditions; zero baseline has no percentage', async () => {
  async function* events() {
    yield { event: /** @type {const} */ ('sample'), data: sample(0) };
    yield { event: /** @type {const} */ ('sample'), data: sample(1000) };
  }
  const before = await summarizeEvents(events(), 'before', quality());
  const after = await summarizeEvents(events(), 'after', quality());
  before.conditions = { ...conditions, durationMs: 2000 };
  after.conditions = { ...conditions, durationMs: 2000 };
  assert.equal(compareSummaries(before, after).comparable, true);
  after.conditions.requests = 60;
  assert.equal(compareSummaries(before, after).verdict, 'inconclusive');
  assert(compareSummaries(before, after).reasons.includes('different condition: requests'));
  assert.equal(percentage(0, 100), null);
  assert.equal(percentage(100, 50), -50);
});

test('summarizes 0.3.x header, error, suspendedMs, dropped.errors, aborted spans and window hotspots', async () => {
  const raw = [
    header({ commit: 'ABCDEF012345' }),
    sample(1000, { pid: 1234, dropped: { samples: 0, spans: 0 } }),
    sample(7000, {
      pid: 1234,
      suspendedMs: 5000,
      eventLoop: { min: 0, max: 0, mean: 0, p50: 0, p99: 0 },
      dropped: { samples: 0, spans: 0, errors: 2 },
    }),
    sample(8000, { pid: 1234, dropped: { samples: 0, spans: 0, errors: 5 } }),
    span(1000, 50_000_000, { aborted: true, parentSpanId: 'b'.repeat(16) }),
    errorRecord(1500, { origin: 'handled', class: 'TypeError', traceId: 'a'.repeat(32) }),
    errorRecord(2000, { origin: 'uncaught', class: 'RangeError' }),
  ];
  async function* rawEvents() {
    for (const value of raw) {
      const record = parseRecord(value);
      assert(record, 'expected valid 0.3.x record');
      yield record;
    }
  }
  const summary = await summarizeEvents(rawEvents(), 'raw-031', quality());
  assert.equal(summary.counts.headers, 1);
  assert.equal(summary.counts.errors, 2);
  assert.deepEqual(summary.commits, ['abcdef012345']);
  assert.equal(summary.errors.count, 2);
  assert.equal(summary.errors.itemized, 2);
  assert.deepEqual(summary.errors.byOrigin, { uncaught: 1, rejection: 0, handled: 1 });
  assert.deepEqual(summary.errors.classes, [
    { class: 'RangeError', count: 1 },
    { class: 'TypeError', count: 1 },
  ]);
  assert.equal(summary.metrics.observedAbortedRequests, 1);
  // Suspended sample does not count as a gap or stall and does not dilute eventLoopMeanNs.
  assert.equal(summary.quality.gaps, 0);
  assert.equal(summary.quality.stalledSamples, 0);
  assert.equal(summary.quality.suspendedSamples, 1);
  assert.equal(summary.quality.suspendedMs, 5000);
  assert.equal(summary.metrics.eventLoopMeanNs, 10_000_000);
  assert.equal(summary.quality.loss.delta.errors, 5);
  const problems = evidenceProblems(summary);
  assert(problems.includes('process was suspended during measurement'));
  assert(problems.includes('records were dropped'));

  // Window records with hotspots, errors, commit and suspended metadata.
  const win = {
    ...window(0),
    commit: 'deadbeef',
    backpressure: {
      events: 2,
      totalStall: 6_000_000,
      maxStall: 4_000_000,
      hotspots: [
        { site: '/app/writer.js:10:2', events: 2, totalStall: 6_000_000, maxStall: 4_000_000 },
      ],
    },
    suspended: { count: 1, totalMs: 2500 },
    count: 2,
    errors: {
      count: 3,
      items: [
        {
          timestamp: 500,
          origin: /** @type {const} */ ('rejection'),
          class: 'Error',
          frames: [{ file: '/app/job.js', line: 9, column: 3 }],
          signature: 'sig-1',
        },
      ],
    },
  };
  async function* windowEvents() {
    const record = parseRecord(win);
    assert(record);
    yield record;
  }
  const winSummary = await summarizeEvents(windowEvents(), 'window-031', quality());
  assert.equal(winSummary.hotspots.length, 1);
  assert.equal(winSummary.hotspots[0].site, '/app/writer.js:10:2');
  assert.deepEqual(winSummary.commits, ['deadbeef']);
  assert.equal(winSummary.counts.errors, 3);
  assert.equal(winSummary.errors.count, 3);
  assert.equal(winSummary.errors.itemized, 1);
  assert.equal(winSummary.errors.byOrigin.rejection, 1);
  assert.equal(winSummary.quality.suspendedSamples, 1);
  assert.equal(winSummary.quality.suspendedMs, 2500);
  assert.equal(winSummary.metrics.eventLoopMeanNs, 10_000_000);
});

test('window dropped counters add observed loss, never make loss known, and skip errors-only windows', async () => {
  /** @param {number} start @param {import('../runtime/types.js').LossCounters} dropped @param {number} [count] */
  const lossy = (start, dropped, count = 1) => ({ ...window(start), count, dropped });
  async function* events() {
    // An errors-only window reports zero counters it never read; the next window's counters
    // are historical, not loss within this recording.
    for (const data of [
      lossy(0, { samples: 0, spans: 0 }, 0),
      lossy(1000, { samples: 5, spans: 1 }),
      lossy(2000, { samples: 7, spans: 1, errors: 2 }),
      lossy(3000, { samples: 1, spans: 0 }),
    ]) {
      const record = parseRecord(data);
      assert(record, 'expected a valid window');
      yield record;
    }
  }
  const summary = await summarizeEvents(events(), 'windows', quality());
  assert.equal(summary.quality.loss.known, false);
  assert.equal(summary.quality.loss.initial, null);
  // 5 -> 7 adds 2 samples and 2 errors; 7 -> 1 is a reset that restarts from 0 (1 sample).
  assert.deepEqual(summary.quality.loss.delta, { samples: 3, spans: 0, errors: 2 });
  assert.equal(summary.quality.loss.resets, 1);
  assert(evidenceProblems(summary).includes('records were dropped'));
});

test('errors-only windows leave memory alone and window error breakdowns are itemized', async () => {
  const item = {
    timestamp: 500,
    origin: /** @type {const} */ ('handled'),
    class: 'TypeError',
    frames: [{ file: '/app/handler.js', line: 42, column: 7 }],
    signature: 'sig',
  };
  const errorsOnly = {
    ...window(0),
    count: 0,
    eventLoop: { max: 0, p99: 0, mean: 0 },
    memory: { heapUsedLast: 0, heapUsedMax: 0, rssLast: 0, rssMax: 0 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0 },
    errors: { count: 15, items: Array.from({ length: 10 }, () => item) },
  };
  async function* events() {
    for (const data of [errorsOnly, window(1000), window(2000)]) {
      const record = parseRecord(data);
      assert(record, 'expected a valid window');
      yield record;
    }
  }
  const summary = await summarizeEvents(events(), 'windows', quality());
  assert.deepEqual(summary.memory.first, { heapUsed: 1024, rss: 8192 });
  assert.deepEqual(summary.memory.last, { heapUsed: 1024, rss: 8192 });
  assert.equal(summary.errors.count, 15);
  assert.equal(summary.errors.itemized, 10);
  assert.equal(summary.errors.byOrigin.handled, 10);
  assert.deepEqual(summary.errors.classes, [{ class: 'TypeError', count: 10 }]);
});

test('a field whose string conversion throws makes the line invalid; reading continues', async () => {
  const noString = { toString: null };
  const badError = { ...errorRecord(1000), origin: noString };
  const badItem = { timestamp: 500, origin: noString, class: 'E', frames: [], signature: 's' };
  const alert = {
    ruleId: 'r',
    metric: 'eventLoop.p99',
    threshold: 1,
    observed: 2,
    windowStart: 0,
    windowEnd: 1,
  };
  for (const value of [
    badError,
    { type: 'error', origin: noString, frames: [] },
    { ...window(0), errors: { count: 1, items: [badItem] } },
    { event: 'alert', data: { ...alert, comparison: noString, state: 'firing' } },
    { event: 'alert', data: { ...alert, comparison: '>', state: noString } },
  ])
    assert.equal(classifyLine(JSON.stringify(value)).kind, 'invalid');
  assert.equal(classifyLine(JSON.stringify({ event: noString, data: {} })).kind, 'log');
  await withDirectory(async (directory) => {
    const path = join(directory, 'bad-origin.ndjson');
    await writeFile(path, ndjson([sixSamples[0], badError, sixSamples[1]]));
    const summary = await summarizeFile(path);
    assert.equal(summary.counts.samples, 2);
    assert.equal(summary.quality.invalidRecords, 1);
  });
});

test('errors of classes past the first 1,000 are counted as one (other) class', async () => {
  const values = [
    ...Array.from({ length: 1000 }, (_, i) => errorRecord(i, { class: 'OneOff' + i })),
    ...Array.from({ length: 2000 }, (_, i) => errorRecord(1000 + i, { class: 'Dominant' })),
    errorRecord(3000, { class: 'OneOff0' }),
  ];
  async function* events() {
    for (const value of values) {
      const record = parseRecord(value);
      assert(record, 'expected a valid error record');
      yield record;
    }
  }
  const summary = await summarizeEvents(events(), 'errors', quality());
  assert.equal(summary.errors.count, 3001);
  assert.equal(summary.errors.itemized, 3001);
  assert.equal(summary.errors.classes.length, 20);
  assert.deepEqual(summary.errors.classes[0], { class: '(other)', count: 2000 });
  // A class tracked before the cap keeps its own count.
  assert.deepEqual(summary.errors.classes[1], { class: 'OneOff0', count: 2 });
});

test('memory maxima come only from windows with samples', async () => {
  const errorsOnly = {
    ...window(0),
    count: 0,
    eventLoop: { max: 0, p99: 0, mean: 0 },
    memory: { heapUsedLast: 0, heapUsedMax: 0, rssLast: 0, rssMax: 0 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0 },
    errors: { count: 1, items: [] },
  };
  /** @param {unknown[]} values */
  async function* events(values) {
    for (const value of values) {
      const record = parseRecord(value);
      assert(record, 'expected a valid window');
      yield record;
    }
  }
  const alone = await summarizeEvents(events([errorsOnly]), 'windows', quality());
  assert.equal(alone.metrics.heapUsedMaxBytes, undefined);
  assert.equal(alone.metrics.rssMaxBytes, undefined);
  const mixed = await summarizeEvents(events([errorsOnly, window(1000)]), 'windows', quality());
  assert.equal(mixed.metrics.heapUsedMaxBytes, 2048);
  assert.equal(mixed.metrics.rssMaxBytes, 16384);
});

test('parses both alert kinds and the regression report; a malformed one is invalid, not a log', () => {
  const threshold = {
    ruleId: 'lag',
    metric: 'eventLoop.p99',
    comparison: '>',
    threshold: 50_000_000,
    observed: 60_000_000,
    windowStart: 0,
    windowEnd: 1000,
    state: 'firing',
  };
  assert.equal(parseRecord(threshold)?.event, 'alert');
  // A file or webhook sink writes the alert itself, without an envelope.
  assert.equal(parseRecord(newSinceCommitAlert(1000))?.event, 'alert');
  assert.equal(parseRecord({ event: 'alert', data: newSinceCommitAlert(1000) })?.event, 'alert');
  assert.equal(parseRecord({ event: 'regression', data: regressionReport() })?.event, 'regression');
  // Only the dashboard sends a report, always enveloped.
  assert.equal(parseRecord(regressionReport()), null);
  for (const broken of [
    newSinceCommitAlert(1000, { state: /** @type {any} */ ('resolved') }),
    newSinceCommitAlert(1000, { memory: /** @type {any} */ ('forever') }),
    newSinceCommitAlert(1000, { requests: -1 }),
    { ...newSinceCommitAlert(1000), signature: undefined },
    { ...threshold, kind: 'other' },
  ]) {
    assert.equal(parseRecord(broken), null);
    assert.equal(classifyLine(JSON.stringify(broken)).kind, 'invalid');
  }
  assert.equal(
    parseRecord({ event: 'regression', data: { ...regressionReport(), advisory: false } }),
    null,
  );
  // A known envelope with a malformed payload, or a truncated bare alert, is corrupt data.
  for (const line of [
    JSON.stringify({ event: 'regression', data: null }),
    '{"kind":"new-since-commit",',
  ])
    assert.equal(classifyLine(line).kind, 'invalid', line);
  // Application logs that only share a field name stay logs.
  for (const log of [
    { event: 'error', msg: 'db down' },
    { kind: 'audit', user: 'x' },
  ])
    assert.equal(classifyLine(JSON.stringify(log)).kind, 'log');
  assert.equal(classifyLine('{"kind":"audit",').kind, 'log');
});

test('summary keeps the first 10 new-since-commit alerts and the last regression report', async () => {
  async function* events() {
    for (let index = 0; index < 12; index++) {
      const record = parseRecord(newSinceCommitAlert(1000 * (index + 1), { class: 'E' + index }));
      assert(record);
      yield record;
    }
    for (const verdict of /** @type {const} */ (['not-enough-data', 'regression'])) {
      const report = regressionReport(verdict);
      report.comparisons[0].previous = {
        ...report.comparisons[0].previous,
        ...{ note: 'x'.repeat(200_000) },
      };
      const record = parseRecord({ event: 'regression', data: report });
      assert(record);
      yield record;
    }
  }
  const result = await summarizeEvents(events(), 'fixture', quality());
  assert.equal(result.counts.alerts, 12);
  assert.equal(result.counts.regressions, 2);
  assert.equal(result.newSinceCommit.length, 10);
  assert.deepEqual(result.newSinceCommit[0], {
    signature: 'v1:' + 'a'.repeat(64),
    class: 'E0',
    commit: 'fedcba9876543210',
    previousCommit: '0123456789abcdef',
    requests: 120,
    memory: 'persisted',
  });
  assert.equal(result.regression?.[0].verdict, 'regression');
  assert.equal(result.regression?.[0].current.value, 20_000_000.5);
  // Extra fields on a report never reach the summary, so they cannot bypass the text limit.
  assert.deepEqual(Object.keys(result.regression?.[0].previous ?? {}), [
    'commit',
    'value',
    'windows',
  ]);
  assert.equal(result.quality.invalidRecords, 0);
});

test('an "error" or "header" log envelope without agent fields stays a log', () => {
  for (const log of [
    { event: 'error', data: { msg: 'db timeout' } },
    { event: 'error', data: null },
    { event: 'header', data: { msg: 'request headers', host: 'example.test' } },
    // A pid or an origin is not enough without the type the agent writes beside it.
    { event: 'header', data: { pid: 4321, name: 'x-request-id' } },
    { event: 'error', data: { origin: 'uncaught', msg: 'boom' } },
  ])
    assert.equal(classifyLine(JSON.stringify(log)).kind, 'log', JSON.stringify(log));
  // A payload that would be Pharn Node Diagnostics data on its own line marks a malformed envelope as corrupt.
  for (const broken of [
    { event: 'error', data: { type: 'error', origin: 'uncaught' } },
    { event: 'error', data: { type: 'error', frames: [] } },
    // Origin and frames lost: the numeric timestamp still marks agent data.
    { event: 'error', data: { type: 'error', pid: 1, timestamp: 5, class: 'E' } },
    { event: 'header', data: { type: 'header', pid: 1234, commit: 7 } },
  ])
    assert.equal(classifyLine(JSON.stringify(broken)).kind, 'invalid', JSON.stringify(broken));
});

test('a cut "error" or "header" log envelope stays a log; other cut envelopes are corrupt', () => {
  for (const log of ['{"event":"error","data":{"msg":"db', '{"event": "header", "data": {"ho'])
    assert.equal(classifyLine(log).kind, 'log', log);
  for (const broken of [
    '{"event":"sample","data":{"pid":1',
    '{"event":"errors","data":{',
    '{"event":"error","data":{"type":"error","pid":1',
  ])
    assert.equal(classifyLine(broken).kind, 'invalid', broken);
});

test('an errors-only window does not widen the runtime period', async () => {
  const errorsOnly = {
    ...window(0),
    count: 0,
    eventLoop: { max: 0, p99: 0, mean: 0 },
    memory: { heapUsedLast: 0, heapUsedMax: 0, rssLast: 0, rssMax: 0 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0 },
    errors: { count: 1, items: [] },
  };
  async function* events() {
    for (const data of [errorsOnly, window(1000), window(2000), span(500, 100_000_000)]) {
      const record = parseRecord(data);
      assert(record, 'expected a valid record');
      yield record;
    }
  }
  const summary = await summarizeEvents(events(), 'windows', quality());
  assert.deepEqual(summary.period, { startMs: 1000, endMs: 3000, durationMs: 2000 });
  assert.equal(summary.errors.count, 1);
  // The span started in the unmeasured window, so it is outside the runtime period.
  assert.equal(summary.requests.inPeriod, 0);
  assert.equal(summary.requests.outsidePeriod, 1);
});

test('event-loop maxima are null, not missing, when every sample was suspended', async () => {
  async function* events() {
    for (const timestamp of [1000, 2000]) {
      const record = parseRecord(sample(timestamp, { suspendedMs: 900 }));
      assert(record, 'expected a valid sample');
      yield record;
    }
  }
  const summary = await summarizeEvents(events(), 'suspended', quality());
  assert.equal(summary.metrics.eventLoopMaxNs, null);
  assert.equal(summary.metrics.maxSampleP99Ns, null);
  assert.ok(Object.hasOwn(summary.metrics, 'eventLoopMaxNs'));
});
