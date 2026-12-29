import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { repoRoot, sleep } from '../../test/support.js';

// The stdout reader goes away (`pharn-node-diagnostics serve` exits, `| head` has read enough). The agent turns
// off, and it must leave nothing on `process.stdout` that changes what the app's own stdout errors
// do: without the agent an `EPIPE` on the app's write is an unhandled `error` and ends the process.

const AGENT_ENTRY = join(repoRoot, 'dist', 'esm', 'agent', 'auto.js');
const AGENT_URL = pathToFileURL(AGENT_ENTRY).href;
const CLOSE_AFTER_MS = 1_000;

type Result = { code: number | null; stderr: string };

let workDir: string | undefined;

afterAll(() => {
  if (workDir !== undefined) rmSync(workDir, { recursive: true, force: true });
});

function appFile(name: string, source: string): string {
  workDir ??= mkdtempSync(join(tmpdir(), 'pharn-node-diagnostics-stdout-gone-'));
  const file = join(workDir, name);
  writeFileSync(file, source);
  return file;
}

/** Run the app, close the child's stdout pipe after CLOSE_AFTER_MS; `code` is null if it kept running. */
async function run(
  app: string,
  options: { agent: boolean; intervalMs?: number; waitMs?: number },
): Promise<Result> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('PHARN_NODE_DIAGNOSTICS_')) delete env[key];
  }
  if (options.intervalMs !== undefined)
    env['PHARN_NODE_DIAGNOSTICS_INTERVAL_MS'] = String(options.intervalMs);
  const args = options.agent ? ['--import', AGENT_URL, app] : [app];
  const child = spawn(process.execPath, args, {
    cwd: workDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.on('data', () => undefined);
  child.stdout.on('error', () => undefined);
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => {
      resolve(code);
    });
  });
  await sleep(CLOSE_AFTER_MS);
  child.stdout.destroy();
  const outcome = await Promise.race([
    exited,
    sleep(options.waitMs ?? 8_000).then(() => 'running' as const),
  ]);
  if (outcome === 'running') {
    child.kill();
    await exited;
    return { code: null, stderr };
  }
  return { code: outcome, stderr };
}

function withoutAgentLine(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.startsWith('[pharn-node-diagnostics] agent disabled'))
    .join('\n');
}

function agentDisabledCount(text: string): number {
  return text.match(/agent disabled/g)?.length ?? 0;
}

// On Windows with stdout a pipe the agent writes fd 1 through its own writer and adds no listeners
// to `process.stdout` (docs/LIMITS.md section 2), so there is nothing to leave behind.
describe.skipIf(process.platform === 'win32')('agent output on stdout, reader goes away', () => {
  it('agent write fails first: the app then ends as it does without the agent', async () => {
    const app = appFile(
      'agent-first.mjs',
      `setTimeout(() => { process.stdout.write('late line\\n'); }, 2500);\n`,
    );
    const without = await run(app, { agent: false });
    const withAgent = await run(app, { agent: true, intervalMs: 250 });
    expect(without.code).toBe(1);
    expect(withAgent.stderr).toContain('[pharn-node-diagnostics] agent disabled: write EPIPE');
    expect(agentDisabledCount(withAgent.stderr)).toBe(1);
    expect(withAgent.code).toBe(without.code);
    expect(withoutAgentLine(withAgent.stderr)).toContain('write EPIPE');
    expect(withAgent.stderr).not.toContain('ERR_STREAM');
  }, 40_000);

  it('app write fails first: the first is absorbed, the second ends the app with EPIPE', async () => {
    const app = appFile(
      'app-first.mjs',
      `setTimeout(() => { process.stdout.write('one\\n'); }, 2500);
setTimeout(() => { process.stdout.write('two\\n'); }, 2700);
setTimeout(() => process.exit(0), 6000);
`,
    );
    const result = await run(app, { agent: true, intervalMs: 10_000 });
    expect(result.code, result.stderr).toBe(1);
    expect(result.stderr).toContain('EPIPE');
    expect(result.stderr).not.toContain('ERR_STREAM_WRITE_AFTER_END');
    expect(agentDisabledCount(result.stderr)).toBe(1);
  }, 40_000);

  it('a child that never writes to stdout keeps running, with spans queued', async () => {
    const app = appFile(
      'silent.mjs',
      `import http from 'node:http';
const server = http.createServer((req, res) => res.end('ok'));
server.listen(0, () => {
  const { port } = server.address();
  const hit = () => new Promise((resolve) => {
    http.get({ port }, (r) => { r.resume(); r.on('end', resolve); }).on('error', resolve);
  });
  for (let i = 0; i < 8; i += 1) {
    (async () => { for (;;) await hit(); })();
  }
});
`,
    );
    const result = await run(app, { agent: true, intervalMs: 250, waitMs: 4_000 });
    expect(result.code, result.stderr).toBeNull();
    expect(agentDisabledCount(result.stderr)).toBe(1);
  }, 40_000);

  it('leaves no error listener behind and keeps the listener the app added', async () => {
    const app = appFile(
      'listeners.mjs',
      `const before = process.stdout.listenerCount('error');
let appCalls = 0;
process.stdout.on('error', () => { appCalls += 1; });
await import(${JSON.stringify(AGENT_URL)});
setTimeout(() => {
  process.stderr.write('result ' + before + ' ' + process.stdout.listenerCount('error') + ' ' + appCalls + '\\n');
}, 2500);
`,
    );
    const result = await run(app, { agent: false, intervalMs: 250 });
    const match = /result (\d+) (\d+) (\d+)/.exec(result.stderr);
    expect(match, result.stderr).not.toBeNull();
    // Only the app's own listener is added on top of the count before the agent started.
    expect(Number(match?.[2])).toBe(Number(match?.[1]) + 1);
    expect(Number(match?.[3])).toBeGreaterThan(0);
    expect(agentDisabledCount(result.stderr)).toBe(1);
  }, 40_000);
});
