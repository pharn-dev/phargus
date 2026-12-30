import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, RUN_TIMEOUT_MS, tempDir } from '../../test/support.js';
import type { ErrorRecord } from './error-record.js';
import type { SpanRecord } from './span-record.js';

// CORE-1127: a worker thread runs no agent of its own. When an error ends it, the main thread's agent
// writes one `error` line with the worker's frames, and the app behaves as it does without the agent.

const ESM_ENTRY = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
const CJS_ENTRY = join(repoRoot, 'dist', 'cjs', 'agent', 'auto.js');
const TEST_TIMEOUT_MS = 3 * RUN_TIMEOUT_MS;

afterAll(cleanup, 60_000);

// Real path: the frames name the file as Node resolved it (macOS's /var is /private/var).
const dir = realpathSync(tempDir('pharn-node-diagnostics-worker-error-'));

function write(name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
}

const WORKER = write(
  'worker.mjs',
  `function charge() {
  throw Object.assign(new TypeError('card 4111 declined', { cause: new RangeError('limit') }), {
    code: 'ERR_DECLINED',
  });
}
charge();
`,
);

/** An app that waits for the agent to start (never, without one), then starts the worker. */
function app(name: string, afterWorker: string): string {
  return write(
    name,
    `const { Worker } = require('node:worker_threads');
const ready = Symbol.for('pharn-node-diagnostics.captureError');
const run = () => {
  const worker = new Worker(${JSON.stringify(WORKER)});
  ${afterWorker}
};
const poll = () => {
  if (process.env.WAIT_FOR_AGENT !== '1' || typeof globalThis[ready] === 'function') run();
  else setTimeout(poll, 5);
};
poll();
`,
  );
}

function node(args: readonly string[], env: Record<string, string>): SpawnSyncReturns<string> {
  const result = spawnSync(process.execPath, args, {
    cwd: dir,
    env: cliEnv({ PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50', ...env }),
    encoding: 'utf8',
    timeout: RUN_TIMEOUT_MS,
  });
  expect(result.error, `child failed to run: ${String(result.error)}`).toBeUndefined();
  return result;
}

function agentLines(text: string): Array<ErrorRecord | SpanRecord> {
  return text
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as ErrorRecord | SpanRecord);
}

function errorLines(text: string): ErrorRecord[] {
  return agentLines(text).filter((line) => line.type === 'error');
}

// Each app reports what it sees on stderr, so an extra listener or a changed order would show.
const LISTENS = app(
  'listens.cjs',
  `worker.once('error', (error) => {
    process.stderr.write('app: ' + error.message + ' ' + worker.listenerCount('error') + '\\n');
  });
  worker.on('exit', (code) => {
    process.stderr.write('exit ' + code + '\\n');
    setTimeout(() => process.stderr.write('still running\\n'), 50);
  });`,
);
const NO_LISTENER = app('no-listener.cjs', '');
const RETHROWS = app('rethrows.cjs', "worker.on('error', (error) => { throw error; });");
const REJECTS = app(
  'rejects.cjs',
  "void new Promise((_resolve, reject) => worker.on('error', reject));",
);

const FAILING_WORKER = join(repoRoot, 'src', 'agent', 'fixtures', 'failing-worker.cjs');

// `/start` starts the worker and ends. `/work` makes it fail, and is in flight until it has.
const SERVES = write(
  'serves.cjs',
  `const { createServer, get } = require('node:http');
const { Worker } = require('node:worker_threads');
let worker;
const server = createServer((request, response) => {
  if (request.url === '/start') {
    worker = new Worker(${JSON.stringify(FAILING_WORKER)});
    response.end();
    return;
  }
  worker.once('error', () => response.end());
  worker.postMessage('fail');
});
const send = (path) =>
  new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port: server.address().port, path, agent: false }, (response) => {
      response.resume();
      response.on('end', resolve);
    }).on('error', reject);
  });
server.listen(0, '127.0.0.1', async () => {
  await send('/start');
  await send('/work');
  server.close();
});
`,
);

describe('agent — an error that ends a worker thread', () => {
  it.each([
    ['the app listens for it and keeps running', LISTENS, 0, ['--import', ESM_ENTRY]],
    ['the app has no error listener', NO_LISTENER, 1, ['--import', ESM_ENTRY]],
    ['the app’s listener rethrows it', RETHROWS, 1, ['--import', ESM_ENTRY]],
    ['the app’s listener rejects a promise with it', REJECTS, 1, ['--import', ESM_ENTRY]],
    ['the agent is preloaded as CommonJS', LISTENS, 0, ['--require', CJS_ENTRY]],
  ])(
    'one uncaught line with the worker’s frames when %s; exit code and stderr are unchanged',
    (_case, file, status, preload) => {
      const bare = node([file], {});
      const withAgent = node([...preload, file], { WAIT_FOR_AGENT: '1' });

      expect(bare.status, bare.stderr).toBe(status);
      expect(withAgent.status, withAgent.stderr).toBe(status);
      expect(withAgent.signal).toBe(bare.signal);
      expect(withAgent.stderr).toBe(bare.stderr);

      const errors = errorLines(withAgent.stdout);
      expect(errors, withAgent.stdout).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        pid: withAgent.pid,
        origin: 'uncaught',
        class: 'TypeError',
        causes: ['RangeError'],
        code: 'ERR_DECLINED',
      });
      expect(errors[0]?.frames[0]).toMatchObject({
        file: pathToFileURL(WORKER).href,
        line: 2,
        function: 'charge',
      });
      // No message by default. Words, not the card number: a measured value can hold its digits.
      expect(errors[0]).not.toHaveProperty('message');
      expect(withAgent.stdout).not.toContain('card 4111');
      expect(withAgent.stdout).not.toContain('declined');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the line has the trace id of the request that started the worker, not of the one it works for',
    () => {
      const run = node(['--import', ESM_ENTRY, SERVES], {});
      expect(run.status, run.stderr).toBe(0);
      const idOf = (path: string): string | undefined =>
        agentLines(run.stdout).find((line) => line.type === 'span' && line.path === path)?.traceId;
      const started = idOf('/start');
      expect(started, run.stdout).toMatch(/^[0-9a-f]{32}$/);
      expect(idOf('/work')).toMatch(/^[0-9a-f]{32}$/);
      expect(idOf('/work')).not.toBe(started);
      const errors = errorLines(run.stdout);
      expect(errors, run.stdout).toHaveLength(1);
      expect(errors[0]).toMatchObject({ origin: 'uncaught', class: 'URIError', traceId: started });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'writes nothing when the agent is off',
    () => {
      const off = node(['--import', ESM_ENTRY, LISTENS], { PHARN_NODE_DIAGNOSTICS_ENABLED: '0' });
      expect(off.status, off.stderr).toBe(0);
      expect(off.stdout).toBe('');
    },
    TEST_TIMEOUT_MS,
  );
});
