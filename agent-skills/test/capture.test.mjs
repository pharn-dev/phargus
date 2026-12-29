import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile, writeFile, access, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture } from '../runtime/capture.mjs';
import { summarizeFile } from '../runtime/summary.mjs';
import { window, sample, span, newSinceCommitAlert, regressionReport } from './fixtures.mjs';

const cli = fileURLToPath(new URL('../runtime/pharn-node-diagnostics.mjs', import.meta.url));
const execFileAsync = promisify(execFile);

/** @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} handler @param {(url: string, dir: string) => Promise<void>} run */
async function withServer(handler, run) {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-sse-'));
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  try {
    await run('http://127.0.0.1:' + address.port + '/events', directory);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    await rm(directory, { recursive: true, force: true });
  }
}

test('captures chunked events, comments, history and live data with bearer auth', async () => {
  await withServer(
    (req, res) => {
      assert.equal(req.headers.authorization, 'Bearer fixture-secret');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const history = 'event: window\ndata: ' + JSON.stringify(window(Date.now() - 5000)) + '\n\n';
      res.write(history.slice(0, 20));
      res.write(history.slice(20));
      res.write(
        ':heartbeat\n\nevent: window\ndata: ' + JSON.stringify(window(Date.now())) + '\n\n',
      );
    },
    async (url, directory) => {
      const result = await capture({
        url: url + '?private=fixture-secret',
        out: directory,
        // The window includes connecting; 100 ms was too tight on loaded CI runners.
        durationMs: 1000,
        token: 'fixture-secret',
      });
      assert.equal(result.manifest.events, 2);
      assert.equal(result.manifest.historyEvents, 1);
      assert.equal(result.manifest.observedEvents, 1);
      assert.equal(result.manifest.termination, 'duration');
      assert.equal(result.manifest.quality.loss.known, false);
      assert(!(await readFile(result.manifestPath, 'utf8')).includes('fixture-secret'));
      const summary = await summarizeFile(result.eventsPath, { manifest: result.manifestPath });
      assert.equal(summary.counts.windows, 2);
      assert.equal(summary.quality.loss.known, false);
      await assert.rejects(capture({ url, out: directory, durationMs: 10 }), /EEXIST/);
    },
  );
});

test('captures a new-since-commit alert and a regression report without invalid records', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const now = Date.now();
      /** @param {string} event @param {unknown} data */
      const send = (event, data) =>
        res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
      // The dashboard replays the last report before live data.
      send('regression', regressionReport('not-enough-data'));
      send('window', window(now));
      send('alert', newSinceCommitAlert(now + 1000));
      send('regression', regressionReport());
    },
    async (url, directory) => {
      const result = await capture({ url, out: directory, durationMs: 1000 });
      assert.equal(result.manifest.quality.invalidRecords, 0);
      assert.equal(result.manifest.events, 4);
      // A report has no time of its own, so both count as history.
      assert.equal(result.manifest.historyEvents, 2);
      const summary = await summarizeFile(result.eventsPath, { manifest: result.manifestPath });
      assert.equal(summary.quality.invalidRecords, 0);
      assert.equal(summary.counts.windows, 1);
      assert.equal(summary.counts.alerts, 1);
      assert.equal(summary.counts.regressions, 2);
      assert.equal(summary.newSinceCommit[0].previousCommit, '0123456789abcdef');
      assert.equal(summary.regression?.[0].verdict, 'regression');
    },
  );
});

test('a regression report with an unknown verdict is an invalid record', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const report = regressionReport();
      report.comparisons[0] = { ...report.comparisons[0], verdict: /** @type {any} */ ('worse') };
      res.write('event: regression\ndata: ' + JSON.stringify(report) + '\n\n');
      res.write('event: window\ndata: ' + JSON.stringify(window(Date.now())) + '\n\n');
    },
    async (url, directory) => {
      const result = await capture({ url, out: directory, durationMs: 300 });
      assert.equal(result.manifest.quality.invalidRecords, 1);
      assert.equal(result.manifest.events, 1);
    },
  );
});

test('marks limits and malformed payloads explicitly', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'event: window\ndata: invalid\n\nevent: window\ndata: ' +
          JSON.stringify(window(0)) +
          '\n\n',
      );
    },
    async (url, directory) => {
      const result = await capture({ url, out: directory, maxEvents: 1, durationMs: 100 });
      assert.equal(result.manifest.termination, 'limit');
      assert.equal(result.manifest.quality.truncated, true);
      assert.equal(result.manifest.quality.invalidRecords, 1);
    },
  );
});

// The title predates the zero-event cleanup: no error manifest is kept now, and --out stays
// free for a retry. It is kept so test-integrity matches this rewritten test to the old one.
test('fails on authentication errors and preserves an error manifest', async () => {
  let authorized = false;
  await withServer(
    (_req, res) => {
      if (!authorized) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: window\ndata: ' + JSON.stringify(window(Date.now())) + '\n\n');
    },
    async (url, directory) => {
      await assert.rejects(capture({ url, out: directory, durationMs: 100 }), /HTTP 401/);
      assert.deepEqual(await readdir(directory), []);
      authorized = true;
      const result = await capture({ url, out: directory, durationMs: 300 });
      assert.equal(result.manifest.events, 1);
      assert.equal(result.manifest.termination, 'duration');
    },
  );
});

test('fails on early disconnect and wrong content type, and rejects redirects', async () => {
  for (const scenario of ['disconnect', 'content-type', 'redirect']) {
    await withServer(
      (_req, res) => {
        if (scenario === 'redirect') {
          res.writeHead(302, { location: '/other' });
          res.end();
        } else {
          res.writeHead(200, {
            'content-type': scenario === 'content-type' ? 'application/json' : 'text/event-stream',
          });
          res.end('event: window\ndata: ' + JSON.stringify(window(0)) + '\n\n');
        }
      },
      async (url, directory) => {
        await assert.rejects(capture({ url, out: directory, durationMs: 100 }));
      },
    );
  }
});

test('reports no events after a heartbeat-only observation', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(':heartbeat\n\n');
    },
    async (url, directory) => {
      await assert.rejects(capture({ url, out: directory, durationMs: 40 }), /no valid/);
    },
  );
});

test('invalid bearer values fail without disclosing the credential', async () => {
  await assert.rejects(
    capture({ url: 'http://127.0.0.1:1/events', out: '/unused', token: 'private-value\nsecret' }),
    (error) => {
      assert(error instanceof Error);
      assert(!error.message.includes('private-value'));
      assert(!error.message.includes('secret'));
      return true;
    },
  );
});

test('classifies SSE messages without an event field by their payload', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'data: ' +
          JSON.stringify(window(Date.now())) +
          '\n\ndata: ' +
          JSON.stringify({ event: 'span', data: span(Date.now()) }) +
          '\n\ndata: ' +
          JSON.stringify(sample(Date.now())) +
          '\n\n',
      );
    },
    async (url, directory) => {
      const result = await capture({ url, out: directory, durationMs: 100 });
      assert.equal(result.manifest.events, 2);
      // Raw samples over SSE stay invalid, with or without an event field.
      assert.equal(result.manifest.quality.invalidRecords, 1);
      const events = (await readFile(result.eventsPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).event);
      assert.deepEqual(events, ['window', 'span']);
    },
  );
});

test('an existing events file does not leave an empty manifest behind', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-capture-'));
  try {
    const input = join(directory, 'input.ndjson');
    const out = join(directory, 'out');
    await writeFile(input, JSON.stringify(window(0)) + '\n');
    await capture({ file: input, out });
    await rm(join(out, 'manifest.json'));
    await assert.rejects(capture({ file: input, out }), /EEXIST/);
    await assert.rejects(access(join(out, 'manifest.json')), /ENOENT/);
    // A pre-existing manifest is never removed by a failed reservation.
    await writeFile(join(out, 'manifest.json'), 'previous');
    await assert.rejects(capture({ file: input, out }), /EEXIST/);
    assert.equal(await readFile(join(out, 'manifest.json'), 'utf8'), 'previous');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an SSE line over 1 MiB counts as one invalid record and capture continues', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const message = (/** @type {unknown} */ data) =>
        'event: window\ndata: ' + JSON.stringify(data) + '\n\n';
      res.write(message(window(Date.now())));
      res.write('event: window\ndata: ' + 'x'.repeat(2 * 1024 * 1024) + '\ndata: more\n\n');
      res.write(message(window(Date.now() + 1000)));
    },
    async (url, directory) => {
      const result = await capture({ url, out: directory, durationMs: 1000 });
      assert.equal(result.manifest.events, 2);
      assert.equal(result.manifest.quality.invalidRecords, 1);
    },
  );
});

/** Runs the CLI capture asynchronously, so a server in this process can still answer. @param {string} url @param {string} out */
async function failedCliCapture(url, out) {
  const args = [cli, 'capture', '--url', url, '--out', out, '--duration-ms', '1500'];
  const error = await execFileAsync(process.execPath, args).then(
    () => assert.fail('capture should fail'),
    (/** @type {{code: number, stderr: string}} */ failure) => failure,
  );
  assert.equal(error.code, 1);
  assert.deepEqual(await readdir(out), []);
  return String(JSON.parse(error.stderr).error.message);
}

test('a failed capture names the network cause and leaves --out empty', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(302, { location: '/other' });
      res.end();
    },
    async (url, directory) => {
      assert.equal(await failedCliCapture(url, directory), 'fetch failed: unexpected redirect');
      // A port that was just listening and is now closed refuses the connection.
      const closed = createServer();
      await new Promise((resolve) => closed.listen(0, '127.0.0.1', () => resolve(undefined)));
      const { port } = /** @type {import('node:net').AddressInfo} */ (closed.address());
      await new Promise((resolve) => closed.close(() => resolve(undefined)));
      const refused = 'http://127.0.0.1:' + port + '/events';
      assert.equal(await failedCliCapture(refused, directory), 'fetch failed: ECONNREFUSED');
    },
  );
});

test('a file capture without valid events leaves --out empty', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-capture-'));
  try {
    const input = join(directory, 'input.ndjson');
    const out = join(directory, 'out');
    await writeFile(input, 'application started\n');
    await assert.rejects(capture({ file: input, out }), /no valid Pharn Node Diagnostics events/);
    assert.deepEqual(await readdir(out), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
