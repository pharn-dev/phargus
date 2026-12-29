import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, tempDir } from '../../test/support.js';
import type { ErrorRecord } from './error-record.js';
import type { SpanRecord } from './span-record.js';

// The agent records an uncaught exception or unhandled rejection as one `error` line, written before
// the process exits, and changes nothing about how the process ends: same exit code, same stderr.

const ESM_ENTRY = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
const CJS_ENTRY = join(repoRoot, 'dist', 'cjs', 'agent', 'auto.js');
const RUN_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 60_000;

afterAll(cleanup, 60_000);

// Real path: the frames name the file as Node resolved it (macOS's /var is /private/var).
const dir = realpathSync(tempDir('pharn-node-diagnostics-uncaught-'));

function writeApp(name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
}

function run(
  args: readonly string[],
  extraEnv: Record<string, string> = {},
): SpawnSyncReturns<string> {
  const result = spawnSync(process.execPath, args, {
    cwd: dir,
    env: cliEnv({ PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50', ...extraEnv }),
    encoding: 'utf8',
    timeout: RUN_TIMEOUT_MS,
  });
  expect(result.error, `child failed to run: ${String(result.error)}`).toBeUndefined();
  return result;
}

function linesOf(text: string): unknown[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as unknown);
}

function errorLines(text: string): ErrorRecord[] {
  return linesOf(text).filter(
    (line): line is ErrorRecord => (line as { type?: unknown }).type === 'error',
  );
}

const THROWS = writeApp(
  'throws.mjs',
  `setTimeout(() => {
  const error = new TypeError('card 4111 declined');
  error.code = 'ERR_DECLINED';
  throw error;
}, 150);
`,
);

const REJECTS = writeApp(
  'rejects.mjs',
  `setTimeout(() => {
  Promise.reject(new RangeError('order 42 out of range'));
}, 150);
`,
);

describe('agent — uncaught errors', () => {
  it(
    'an uncaught exception from a timer is written as one error line; exit code and stderr are those of the app without the agent',
    () => {
      const bare = run([THROWS]);
      const withAgent = run(['--import', ESM_ENTRY, THROWS]);

      expect(withAgent.status).toBe(1);
      expect(withAgent.status).toBe(bare.status);
      expect(withAgent.signal).toBe(bare.signal);
      expect(withAgent.stderr).toBe(bare.stderr);

      const errors = errorLines(withAgent.stdout);
      expect(errors, withAgent.stdout).toHaveLength(1);
      const [error] = errors;
      expect(error).toMatchObject({
        type: 'error',
        pid: withAgent.pid,
        origin: 'uncaught',
        class: 'TypeError',
        code: 'ERR_DECLINED',
      });
      expect(Number.isSafeInteger(error?.timestamp)).toBe(true);
      expect(error?.frames[0]).toMatchObject({ file: pathToFileURL(THROWS).href, line: 2 });
      // No message by default: the line names the error, never what it said.
      expect(error).not.toHaveProperty('message');
      expect(withAgent.stdout).not.toContain('declined');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'an unhandled rejection is written as one error line with origin rejection; exit code and stderr are unchanged',
    () => {
      const bare = run([REJECTS]);
      const withAgent = run(['--import', ESM_ENTRY, REJECTS]);

      expect(withAgent.status).toBe(1);
      expect(withAgent.status).toBe(bare.status);
      expect(withAgent.stderr).toBe(bare.stderr);

      const errors = errorLines(withAgent.stdout);
      expect(errors, withAgent.stdout).toHaveLength(1);
      expect(errors[0]).toMatchObject({ origin: 'rejection', class: 'RangeError' });
      expect(errors[0]?.frames[0]?.file).toBe(pathToFileURL(REJECTS).href);
      expect(errors[0]).not.toHaveProperty('message');
      expect(withAgent.stdout).not.toContain('out of range');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the CommonJS entry records it too, and PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1 adds the message',
    () => {
      const withAgent = run(['--require', CJS_ENTRY, THROWS], {
        PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES: '1',
      });
      expect(withAgent.status).toBe(1);
      expect(errorLines(withAgent.stdout)[0]).toMatchObject({
        class: 'TypeError',
        message: 'card 4111 declined',
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'an error thrown at startup, before the agent has read its config, is still recorded',
    () => {
      // CommonJS, preloaded with --require: a throw at the top level of an ES module reaches Node as
      // a rejected module promise, and --import loads even a CommonJS main through the ESM loader.
      const app = writeApp('throws-at-once.cjs', "throw new SyntaxError('at once');\n");
      const bare = run([app]);
      const withAgent = run(['--require', CJS_ENTRY, app]);
      expect(withAgent.status).toBe(bare.status);
      expect(withAgent.stderr).toBe(bare.stderr);
      expect(errorLines(withAgent.stdout)).toMatchObject([
        { origin: 'uncaught', class: 'SyntaxError' },
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a crash before the first sample follows the header line that names its commit, and is the only line without one',
    () => {
      const output = join(dir, 'first-interval.ndjson');
      const app = writeApp(
        'throws-after-header.mjs',
        `import { readFileSync } from 'node:fs';
for (let i = 0; i < 400; i += 1) {
  if (readFileSync(process.env.PHARN_NODE_DIAGNOSTICS_OUTPUT, { encoding: 'utf8', flag: 'a+' }).includes('"header"')) break;
  await new Promise((r) => setTimeout(r, 25));
}
throw new TypeError('early');
`,
      );
      const noSample = { PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '60000' };
      const named = run(['--import', ESM_ENTRY, app], {
        ...noSample,
        PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
        PHARN_NODE_DIAGNOSTICS_COMMIT: 'abcdef1',
      });
      expect(named.status).toBe(1);
      expect(linesOf(readFileSync(output, 'utf8'))).toMatchObject([
        { type: 'header', commit: 'abcdef1' },
        { type: 'error', class: 'TypeError' },
      ]);

      const unnamed = run(['--import', ESM_ENTRY, THROWS], noSample);
      expect(linesOf(unnamed.stdout)).toMatchObject([{ type: 'error', class: 'TypeError' }]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a file output receives the error line',
    () => {
      const output = join(dir, 'agent.ndjson');
      const withAgent = run(['--import', ESM_ENTRY, THROWS], {
        PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
      });
      expect(withAgent.status).toBe(1);
      expect(withAgent.stdout).toBe('');
      expect(errorLines(readFileSync(output, 'utf8'))).toMatchObject([{ class: 'TypeError' }]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'an app whose own uncaughtException handler keeps it running is still seen, and the error carries the trace id of the request that threw',
    () => {
      const app = writeApp(
        'survives.mjs',
        `import { createServer, get } from 'node:http';
process.on('uncaughtException', () => {
  process.stderr.write('handled\\n');
});
const server = createServer((req, res) => {
  res.statusCode = 500;
  res.end();
  setTimeout(() => {
    throw new TypeError('boom ' + req.url);
  }, 5);
});
server.listen(0, '127.0.0.1', () => {
  get('http://127.0.0.1:' + server.address().port + '/boom/42', (res) => res.resume());
  // Long enough for a sample tick to write the request's span, then a clean exit.
  setTimeout(() => server.close(), 600);
});
`,
      );
      const withAgent = run(['--import', ESM_ENTRY, app]);
      expect(withAgent.status, withAgent.stderr).toBe(0);
      expect(withAgent.stderr).toBe('handled\n');

      const errors = errorLines(withAgent.stdout);
      expect(errors, withAgent.stdout).toHaveLength(1);
      const span = linesOf(withAgent.stdout).find(
        (line): line is SpanRecord => (line as SpanRecord).path === '/boom/42',
      );
      expect(span, withAgent.stdout).toBeDefined();
      expect(errors[0]?.traceId).toBe(span?.traceId);
      expect(errors[0]?.origin).toBe('uncaught');
    },
    TEST_TIMEOUT_MS,
  );
});
