import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, tempDir } from '../../test/support.js';

// `pharn-node-diagnostics/nestjs` from the built package: it reaches an agent loaded through the other
// module format, and on its own starts nothing.

afterAll(cleanup, 60_000);

const dir = tempDir('pharn-node-diagnostics-nestjs-');

/** Runs `script` at the repo root, where `@nestjs/*` and the package's own name both resolve. */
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

// One failing request to a NestJS app, once the agent has written its first sample.
const APP = `
const { readFileSync } = await import('node:fs');
const { get } = await import('node:http');
const { createRequire } = await import('node:module');
const { setTimeout: delay } = await import('node:timers/promises');
const { Controller, Get, Module } = await import('@nestjs/common');
const { BaseExceptionFilter, NestFactory } = await import('@nestjs/core');
const { ExpressAdapter } = await import('@nestjs/platform-express');
const require = createRequire(process.cwd() + '/');
const load = (format, name) => (format === 'import' ? import(name) : require(name));
await load(process.env.AGENT_FORMAT, 'pharn-node-diagnostics/agent');
const { exceptionFilter } =
  await load(process.env.NESTJS_FORMAT, 'pharn-node-diagnostics/nestjs');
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
class UsersController { find() { throw new TypeError('failed'); } }
const routes = UsersController.prototype;
Get(':id')(routes, 'find', { value: routes.find });
Controller('users')(UsersController);
class AppModule {}
Module({ controllers: [UsersController] })(AppModule);
const app = await NestFactory.create(AppModule, new ExpressAdapter(), { logger: false });
app.useGlobalFilters(exceptionFilter(new BaseExceptionFilter(app.getHttpAdapter())));
await app.listen(0, '127.0.0.1');
const { port } = app.getHttpServer().address();
get({ host: '127.0.0.1', port, path: '/users/42', agent: false }, (res) => {
  process.stdout.write(String(res.statusCode));
  res.resume();
  res.on('end', async () => {
    await until('"type":"span"');
    await app.close();
    process.exit(0);
  });
});
`;

describe('the built nestjs subpath', () => {
  for (const [agent, integration] of [
    ['import', 'require'],
    ['require', 'import'],
  ] as const) {
    it(`reaches an agent loaded with ${agent} when it is loaded with ${integration}`, () => {
      const output = join(dir, `${agent}-${integration}.ndjson`);
      const status = run(['--input-type=module'], APP, {
        AGENT_FORMAT: agent,
        NESTJS_FORMAT: integration,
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
      [['--input-type=commonjs'], `require('pharn-node-diagnostics/nestjs');${probe}`],
      [
        ['--input-type=module'],
        `import 'pharn-node-diagnostics/nestjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);${probe}`,
      ],
    ];
    for (const [args, script] of scripts) {
      expect(JSON.parse(run(args, script))).toEqual({ symbols: [], patched: false, timers: [] });
    }
  });
});
