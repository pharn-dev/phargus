import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, tempDir } from '../../test/support.js';

// `pharn-node-diagnostics/hono` from the built package: it reaches an agent loaded through the other
// module format, and on its own starts nothing.

afterAll(cleanup, 60_000);

const dir = tempDir('pharn-node-diagnostics-hono-');

/** Runs `script` at the repo root, where `hono` and the package's own name both resolve. */
function run(args: string[], script: string, env: Record<string, string> = {}): string {
  const result = spawnSync(process.execPath, [...args, '-e', script], {
    cwd: repoRoot,
    env: cliEnv(env),
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(result.error, `child failed to run: ${String(result.error)}`).toBeUndefined();
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return result.stdout;
}

// One failing request to a Hono app, once the agent has written its first sample.
const APP = `
const { readFileSync } = await import('node:fs');
const { get } = await import('node:http');
const { createRequire } = await import('node:module');
const { setTimeout: delay } = await import('node:timers/promises');
const { createAdaptorServer } = await import('@hono/node-server');
const { Hono } = await import('hono');
const { routePath } = await import('hono/route');
const require = createRequire(process.cwd() + '/');
const load = (format, name) => (format === 'import' ? import(name) : require(name));
await load(process.env.AGENT_FORMAT, 'pharn-node-diagnostics/agent');
const { errorHandler } = await load(process.env.HONO_FORMAT, 'pharn-node-diagnostics/hono');
const lines = () => {
  try { return readFileSync(process.env.PHARN_NODE_DIAGNOSTICS_OUTPUT, 'utf8'); } catch { return ''; }
};
const until = async (text) => {
  for (let i = 0; i < 400; i += 1) {
    if (lines().includes(text)) return;
    await delay(25);
  }
  throw new Error('the agent never wrote ' + text);
};
await until('"eventLoop"');
const app = new Hono();
app.get('/users/:id', async () => { throw new TypeError('failed'); });
// A handler of its own: the default one prints the error on stderr.
app.onError(errorHandler(routePath, (_error, c) => c.text('failed', 500)));
const server = createAdaptorServer({ fetch: app.fetch }).listen(0, '127.0.0.1', () => {
  get({ host: '127.0.0.1', port: server.address().port, path: '/users/42', agent: false }, (res) => {
    process.stdout.write(String(res.statusCode));
    res.resume();
    res.on('end', async () => {
      await until('"type":"span"');
      server.close(() => process.exit(0));
    });
  });
});
`;

describe('the built hono subpath', () => {
  for (const [agent, integration] of [
    ['import', 'require'],
    ['require', 'import'],
  ] as const) {
    it(`reaches an agent loaded with ${agent} when it is loaded with ${integration}`, () => {
      const output = join(dir, `${agent}-${integration}.ndjson`);
      const status = run(['--input-type=module'], APP, {
        AGENT_FORMAT: agent,
        HONO_FORMAT: integration,
        PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
        PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50',
      });
      expect(status).toBe('500');
      const lines = readFileSync(output, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const errors = lines.filter((line) => line['type'] === 'error');
      const spans = lines.filter((line) => line['type'] === 'span');
      expect(errors).toHaveLength(1);
      expect(spans).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        origin: 'handled',
        class: 'TypeError',
        route: '/users/:id',
        traceId: spans[0]?.['traceId'],
      });
      expect(spans[0]).toMatchObject({ path: '/users/42', statusCode: 500, route: '/users/:id' });
    }, 60_000);
  }

  it('starts no agent, patches nothing, registers nothing and keeps no timer when loaded alone', () => {
    const probe = `
const http = require('node:http');
const events = require('node:events');
process.stdout.write(JSON.stringify({
  symbols: Object.getOwnPropertySymbols(globalThis).map((s) => Symbol.keyFor(s) ?? '')
    .filter((key) => key.startsWith('pharn-node-diagnostics.')),
  patched: http.Server.prototype.emit !== events.EventEmitter.prototype.emit,
  timers: process.getActiveResourcesInfo().filter((r) => r === 'Timeout' || r === 'Immediate'),
}));`;
    const scripts: [string[], string][] = [
      [['--input-type=commonjs'], `require('pharn-node-diagnostics/hono');${probe}`],
      [
        ['--input-type=module'],
        `import 'pharn-node-diagnostics/hono';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);${probe}`,
      ],
    ];
    for (const [args, script] of scripts) {
      expect(JSON.parse(run(args, script))).toEqual({ symbols: [], patched: false, timers: [] });
    }
  });
});
