import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { collect } from '../runtime/operations.mjs';
import { sample, window } from './fixtures.mjs';

const cli = fileURLToPath(new URL('../runtime/pharn-node-diagnostics.mjs', import.meta.url));
const skip = process.platform === 'win32' && 'POSIX signals and FIFOs only';
// Reports the signal listeners left when the process exits, after the command has returned.
const listenerProbe =
  'data:text/javascript,' +
  encodeURIComponent(
    'process.on("exit", () => process.stderr.write(JSON.stringify({ listeners: ' +
      '[process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")] }) + "\\n"));',
  );

/** @type {{child: import('node:child_process').ChildProcess, handles: import('node:fs/promises').FileHandle[]}[]} */
const running = [];
let scratch = '';
test.before(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-signals-'));
});
// A failed assertion never leaves a child or a FIFO end behind.
test.afterEach(async () => {
  for (const { child, handles } of running.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    for (const handle of handles) await handle.close().catch(() => undefined);
  }
});
test.after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

/** @param {string[]} args @param {string[]} [execArgv] */
function helper(args, execArgv = []) {
  const child = spawn(process.execPath, [...execArgv, cli, ...args]);
  /** @type {import('node:fs/promises').FileHandle[]} */
  const handles = [];
  running.push({ child, handles });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => (output.stdout += chunk));
  child.stderr.on('data', (chunk) => (output.stderr += chunk));
  /** @type {Promise<{code: number | null, signal: NodeJS.Signals | null}>} */
  const ended = new Promise((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  );
  return { child, handles, output, ended };
}

/** @param {() => boolean | Promise<boolean>} check @param {string} what */
async function until(check, what) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await sleep(20);
  }
}

/** @param {string} name */
function fifo(name) {
  const path = join(scratch, name);
  execFileSync('mkfifo', [path]);
  return path;
}

/**
 * Opens a FIFO's write end once the child has opened its read end: a non-blocking open fails
 * with ENXIO until then, so it is the readiness signal, never a fixed sleep.
 * @param {string} path @param {{handles: import('node:fs/promises').FileHandle[]}} run
 */
async function openWriter(path, run) {
  /** @type {import('node:fs/promises').FileHandle | undefined} */
  let handle;
  await until(async () => {
    handle = await open(path, constants.O_WRONLY | constants.O_NONBLOCK).catch((error) => {
      if (error.code !== 'ENXIO') throw error;
      return undefined;
    });
    return handle !== undefined;
  }, 'a reader on ' + path);
  run.handles.push(/** @type {import('node:fs/promises').FileHandle} */ (handle));
  return /** @type {import('node:fs/promises').FileHandle} */ (handle);
}

/** @param {string} path */
async function holdsLine(path) {
  return (await readFile(path, 'utf8').catch(() => '')).includes('\n');
}

/** @param {string} out */
async function interruptedManifest(out) {
  const manifestPath = join(out, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.termination, 'interrupted');
  assert.equal(manifest.quality.truncated, true);
  const summary = spawnSync(
    process.execPath,
    [cli, 'summarize', '--file', join(out, 'events.ndjson'), '--manifest', manifestPath],
    { encoding: 'utf8' },
  );
  assert.equal(summary.status, 0, summary.stderr);
  assert.equal(JSON.parse(summary.stdout).quality.truncated, true);
}

test('a signal ends summarize at once with no result', { skip }, async () => {
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
    const input = fifo('summarize-' + signal + '.fifo');
    const run = helper(['summarize', '--file', input]);
    // The open write end keeps the read blocked: only the signal can end the command.
    await openWriter(input, run);
    run.child.kill(signal);
    assert.deepEqual(await run.ended, { code: null, signal });
    assert.equal(run.output.stdout, '');
  }
});

test('SIGTERM stops capture --file with a manifest that summarize reads', { skip }, async () => {
  const input = fifo('capture.fifo');
  const out = join(scratch, 'file-capture');
  const run = helper(['capture', '--file', input, '--out', out], ['--import', listenerProbe]);
  const writer = await openWriter(input, run);
  await writer.write(JSON.stringify(sample(Date.now())) + '\n');
  await until(() => holdsLine(join(out, 'events.ndjson')), 'the captured event');
  run.child.kill('SIGTERM');
  // The writer stays open and silent, so the manifest proves the signal stopped the record loop.
  await until(() => run.output.stdout.includes('"manifestPath"'), 'the capture result');
  // A pending FIFO read cannot be cancelled: the process exits once the writer closes.
  await writer.close();
  const ending = await run.ended;
  assert.equal(ending.code, 0, run.output.stderr);
  assert.equal(JSON.parse(run.output.stdout).manifest.termination, 'interrupted');
  assert.match(run.output.stderr, /\{"listeners":\[0,0\]\}/);
  await interruptedManifest(out);
});

test('SIGTERM stops capture --url with an interrupted manifest', { skip }, async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('event: window\ndata: ' + JSON.stringify(window(Date.now())) + '\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const out = join(scratch, 'url-capture');
    const run = helper(['capture', '--url', 'http://127.0.0.1:' + port + '/', '--out', out]);
    await until(() => holdsLine(join(out, 'events.ndjson')), 'the captured event');
    run.child.kill('SIGTERM');
    const ending = await run.ended;
    assert.equal(ending.code, 0, run.output.stderr);
    await interruptedManifest(out);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
});

test('an interrupted capture --file with no events leaves no files', { skip }, async () => {
  const input = fifo('empty.fifo');
  const out = join(scratch, 'empty-capture');
  const run = helper(['capture', '--file', input, '--out', out]);
  const writer = await openWriter(input, run);
  run.child.kill('SIGTERM');
  await until(
    () => run.output.stderr.includes('no valid Pharn Node Diagnostics events'),
    'the capture error',
  );
  await writer.close();
  assert.equal((await run.ended).code, 1);
  await assert.rejects(access(join(out, 'events.ndjson')), { code: 'ENOENT' });
  await assert.rejects(access(join(out, 'manifest.json')), { code: 'ENOENT' });
});

/**
 * A project with a stand-in Pharn Node Diagnostics 0.10.0. Its collector counts the records it consumes as
 * windows and reports each one on stderr; its dashboard serves nothing. resolvePharnNodeDiagnostics only
 * checks that all six subpath exports exist; collect loads the collector and the dashboard.
 */
async function pharnNodeDiagnosticsProject() {
  const project = await mkdtemp(join(scratch, 'project-'));
  const root = join(project, 'node_modules', 'pharn-node-diagnostics');
  await mkdir(root, { recursive: true });
  await writeFile(join(project, 'package.json'), '{}');
  await writeFile(
    join(root, 'collector.cjs'),
    `exports.createCollector = () => {
  const consumed = [];
  const none = { snapshot: () => [] };
  return {
    windows: { snapshot: () => consumed },
    spans: none,
    alerts: none,
    async consume(source) {
      for await (const record of source) {
        consumed.push(record);
        process.stderr.write('{"event":"consumed"}\\n');
      }
    },
    async close() {},
  };
};
`,
  );
  await writeFile(
    join(root, 'dashboard.cjs'),
    `exports.createDashboardServer = async () => ({ url: 'http://127.0.0.1:0', async close() {} });\n`,
  );
  const unused = ['agent', 'analyzer', 'plugin-runner', 'otel'];
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'pharn-node-diagnostics',
      version: '0.10.0',
      exports: {
        ...Object.fromEntries(unused.map((name) => ['./' + name, './collector.cjs'])),
        './collector': './collector.cjs',
        './dashboard': './dashboard.cjs',
        './package.json': './package.json',
      },
    }),
  );
  return project;
}

test(
  'collect --duration-ms returns while a FIFO writer stays open and silent',
  { skip, timeout: 30_000 },
  async () => {
    const input = fifo('collect-duration.fifo');
    const project = await pharnNodeDiagnosticsProject();
    const run = helper(['collect', '--project', project, '--file', input, '--duration-ms', '100']);
    // Nothing is written: the timer can fire before this open, and a line written after the
    // child dropped its read end would fail with EPIPE.
    const writer = await openWriter(input, run);
    // The CLI prints the result only after collect closed the dashboard and the collector.
    await until(() => run.output.stdout.includes('"command": "collect"'), 'the collect result');
    // A pending FIFO read cannot be cancelled: the process exits once the writer closes.
    await writer.close();
    assert.equal((await run.ended).code, 0, run.output.stderr);
    const result = JSON.parse(run.output.stdout);
    assert.equal(result.windows, 0);
    assert.equal(result.quality.invalidRecords, 0);
  },
);

test(
  'SIGTERM stops collect --file while a FIFO writer stays open and silent',
  { skip, timeout: 30_000 },
  async () => {
    const input = fifo('collect-signal.fifo');
    const run = helper([
      'collect',
      '--project',
      await pharnNodeDiagnosticsProject(),
      '--file',
      input,
    ]);
    const writer = await openWriter(input, run);
    await writer.write(JSON.stringify(sample(Date.now())) + '\n');
    // Once the collector has the sample, the next read waits on the silent writer.
    await until(() => run.output.stderr.includes('"event":"consumed"'), 'the consumed sample');
    run.child.kill('SIGTERM');
    await until(() => run.output.stdout.includes('"command": "collect"'), 'the collect result');
    await writer.close();
    assert.equal((await run.ended).code, 0, run.output.stderr);
    const result = JSON.parse(run.output.stdout);
    assert.equal(result.windows, 1);
    assert.equal(result.quality.invalidRecords, 0);
  },
);

test(
  'collect returns at once on a signal that already fired, while a FIFO writer stays silent',
  { skip, timeout: 30_000 },
  async () => {
    const project = await pharnNodeDiagnosticsProject();
    const input = fifo('collect-aborted.fifo');
    // A read-write open does not block, and its write end stays silent: opening the read end
    // completes at once, and only the signal can end the read.
    const writer = await open(input, constants.O_RDWR);
    const write = process.stderr.write;
    process.stderr.write = () => true;
    let returned = false;
    const result = collect({ project, file: input, signal: AbortSignal.abort() }).finally(() => {
      returned = true;
    });
    try {
      await until(() => returned, 'the collect result');
      assert.equal((await result).command, 'collect');
    } finally {
      process.stderr.write = write;
      // Closing the only writer ends a read that is still pending, so the result settles.
      await writer.close();
      await result.catch(() => undefined);
    }
  },
);
