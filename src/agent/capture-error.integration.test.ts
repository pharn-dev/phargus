import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, tempDir } from '../../test/support.js';
import { HANDLED_ERRORS_PER_SECOND } from './capture-error.js';
import type { ErrorRecord } from './error-record.js';
import type { AgentSampleLine, SpanRecord } from './span-record.js';

// `captureError` from the built package: a handled error becomes one `error` line with origin
// `handled` and the trace id of the request it was captured in, a hot loop is capped and counted on
// the sample line, and with the agent off the call does nothing.

const ESM_ENTRY = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
const CJS_ENTRY = join(repoRoot, 'dist', 'cjs', 'agent', 'auto.js');
const RUN_TIMEOUT_MS = 30_000;
const TEST_TIMEOUT_MS = 60_000;

afterAll(cleanup, 60_000);

const dir = realpathSync(tempDir('pharn-node-diagnostics-capture-'));

function writeApp(name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
}

function run(args: readonly string[], extraEnv: Record<string, string>): SpawnSyncReturns<string> {
  const result = spawnSync(process.execPath, args, {
    cwd: dir,
    env: cliEnv({ PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50', ...extraEnv }),
    encoding: 'utf8',
    timeout: RUN_TIMEOUT_MS,
  });
  expect(result.error, `child failed to run: ${String(result.error)}`).toBeUndefined();
  return result;
}

function linesOf(file: string): Record<string, unknown>[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const errorsOf = (lines: Record<string, unknown>[]): ErrorRecord[] =>
  lines.filter((line) => line['type'] === 'error') as unknown as ErrorRecord[];
const spansOf = (lines: Record<string, unknown>[]): SpanRecord[] =>
  lines.filter((line) => line['type'] === 'span') as unknown as SpanRecord[];
const samplesOf = (lines: Record<string, unknown>[]): AgentSampleLine[] =>
  lines.filter((line) => line['type'] === undefined) as unknown as AgentSampleLine[];

// Waits for the agent's first sample line in its own output file, so the agent has started.
const WAIT_FOR_AGENT = `
import { readFileSync } from 'node:fs';
async function agentStarted() {
  for (let i = 0; i < 400; i += 1) {
    let text = '';
    try { text = readFileSync(process.env.PHARN_NODE_DIAGNOSTICS_OUTPUT, 'utf8'); } catch {}
    if (text.includes('"eventLoop"')) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('the agent did not start');
}
`;

const SERVER_APP = writeApp(
  'server.mjs',
  `${WAIT_FOR_AGENT}
import { createServer, get } from 'node:http';
import { createRequire } from 'node:module';
const { captureError } = process.env.USE_CJS === '1'
  ? createRequire(import.meta.url)(process.env.CJS_ENTRY)
  : await import(process.env.ESM_ENTRY);
await agentStarted();
const server = createServer((req, res) => {
  try {
    throw new TypeError('order 42 failed');
  } catch (error) {
    captureError(error);
    res.statusCode = 500;
    res.end('internal error');
  }
});
server.listen(0, '127.0.0.1', () => {
  get({ host: '127.0.0.1', port: server.address().port, path: '/orders/42', agent: false }, (res) => {
    res.resume();
    res.on('end', () => {
      console.error('status ' + res.statusCode);
      server.close();
    });
  });
});
`,
);

const HOT_LOOP_APP = writeApp(
  'hot-loop.mjs',
  `${WAIT_FOR_AGENT}
const { captureError } = await import(process.env.ESM_ENTRY);
await agentStarted();
const error = new Error('hot loop');
const started = performance.now();
for (let i = 0; i < 100_000; i += 1) captureError(error);
console.log(JSON.stringify({ loopMs: performance.now() - started }));
// Stay alive for a few sample lines, so the drop count is written.
await new Promise((r) => setTimeout(r, 400));
`,
);

const OFF_APP = writeApp(
  'off.mjs',
  `const { captureError } = await import(process.env.ESM_ENTRY);
captureError(new Error('nobody listens'));
captureError(undefined);
console.log('done');
`,
);

describe('agent — captureError', () => {
  it(
    'a handled error inside a request is one error line with origin handled and the trace id of that request span',
    () => {
      const output = join(dir, 'server.ndjson');
      const result = run(['--import', ESM_ENTRY, SERVER_APP], {
        PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
        ESM_ENTRY,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain('status 500');
      const lines = linesOf(output);
      const errors = errorsOf(lines);
      expect(errors, JSON.stringify(lines)).toHaveLength(1);
      const span = spansOf(lines).find((s) => s.name === 'GET /orders/42');
      expect(span?.statusCode).toBe(500);
      expect(errors[0]).toMatchObject({
        type: 'error',
        origin: 'handled',
        class: 'TypeError',
        pid: result.pid,
        traceId: span?.traceId,
      });
      expect(errors[0]?.frames[0]?.file).toBe(pathToFileURL(SERVER_APP).href);
      expect(errors[0]).not.toHaveProperty('message');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'captureError from a require()d copy reaches the agent an --import started, with the same trace id',
    () => {
      const output = join(dir, 'server-cjs.ndjson');
      const result = run(['--import', ESM_ENTRY, SERVER_APP], {
        PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
        USE_CJS: '1',
        CJS_ENTRY,
      });
      expect(result.status, result.stderr).toBe(0);
      const lines = linesOf(output);
      const errors = errorsOf(lines);
      expect(errors, JSON.stringify(lines)).toHaveLength(1);
      const span = spansOf(lines).find((s) => s.name === 'GET /orders/42');
      expect(errors[0]).toMatchObject({ origin: 'handled', traceId: span?.traceId });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'AC-3: 100,000 calls in one window write at most the cap; the rest are counted in the sample line dropped.errors',
    () => {
      const output = join(dir, 'hot-loop.ndjson');
      const result = run([HOT_LOOP_APP], { PHARN_NODE_DIAGNOSTICS_OUTPUT: output, ESM_ENTRY });
      expect(result.status, result.stderr).toBe(0);
      const lines = linesOf(output);
      const errors = errorsOf(lines);
      // The loop takes milliseconds, so it stays in one one-second window; a stall longer than a
      // second (a starved runner) opens one more window per second the loop spanned.
      const { loopMs } = JSON.parse(result.stdout) as { loopMs: number };
      const windows = Math.floor(loopMs / 1000) + 1;
      expect(errors.length).toBeLessThanOrEqual(HANDLED_ERRORS_PER_SECOND * windows);
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.every((e) => e.origin === 'handled')).toBe(true);
      const last = samplesOf(lines).at(-1);
      expect(last?.dropped.errors).toBe(100_000 - errors.length);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'with the agent off, captureError is a no-op and writes nothing',
    () => {
      const result = run([OFF_APP], { PHARN_NODE_DIAGNOSTICS_ENABLED: 'false', ESM_ENTRY });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe('done\n');
      expect(result.stderr).toBe('');
    },
    TEST_TIMEOUT_MS,
  );
});
