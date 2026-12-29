// CORE-257: rule files have a size cap, and a run's watchdog does not time the child's start-up.
// CORE-1324: the child ends with its host, and compile errors name the rule text's own position.
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPluginRunner, loadRulesDirectory, RuleErrorCode } from './index.js';
import { createSandboxProcess } from './sandbox-process.js';

const MIB = 1024 * 1024;

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-sandbox-edges-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('rule file size cap', () => {
  it('reports a 2 MiB rule file as RULE_FILE_UNREADABLE without reading it, and loads a 1 MiB one', async () => {
    const rulesDir = join(dir, 'rules');
    await mkdir(rulesDir);
    const fits = `return [];${' '.repeat(MIB - 'return [];'.length)}`;
    await writeFile(join(rulesDir, 'fits.js'), fits);
    await writeFile(join(rulesDir, 'huge.js'), `return [];${' '.repeat(2 * MIB)}`);

    const loaded = await loadRulesDirectory(rulesDir);
    if (!loaded.ok) throw new Error(loaded.error.message);
    // Ids and lengths only: a failing diff of multi-MiB strings would stall the reporter.
    expect(loaded.rules.map((rule) => rule.id)).toEqual(['fits']);
    expect(loaded.rules[0]?.source === fits).toBe(true);
    expect(loaded.failures).toHaveLength(1);
    const failure = loaded.failures[0];
    expect(failure?.id).toBe('huge');
    expect(failure?.error.code).toBe(RuleErrorCode.RULE_FILE_UNREADABLE);
    // The size branch, not a failed read: its text was never read.
    expect(failure?.error.message).toContain('over the limit of 1048576');
  });
});

describe('sandbox start-up is not timed as the run', { timeout: 30_000 }, () => {
  it('runs `return []` on a cold runner with timeoutMs 50, and still ends an endless loop at timeoutMs', async () => {
    const runner = createPluginRunner({ timeoutMs: 50 });
    try {
      expect(await runner.run('return [];', [])).toEqual({ ok: true, findings: [] });

      const started = performance.now();
      const looped = await runner.run('while (true) {}', []);
      const elapsedMs = performance.now() - started;
      expect(looped.ok).toBe(false);
      if (!looped.ok) expect(looped.error.code).toBe(RuleErrorCode.TIMEOUT);
      // Ended by the isolate's own 50 ms timeout, well before the 1 050 ms watchdog.
      expect(elapsedMs).toBeLessThan(1000);
    } finally {
      await runner.close();
    }
  });

  it('a child that never reports ready is killed at the start-up cap with a typed failure', async () => {
    const script = join(dir, 'never-ready-child.mjs');
    await writeFile(script, `process.on('disconnect', () => process.exit(0));\n`);
    const sandbox = createSandboxProcess(script, { maxFindings: 10, maxResultBytes: 1000 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = sandbox.request(
        {
          source: 'return [];',
          windowsJson: '[]',
          timeoutMs: 50,
          memoryLimitMb: 64,
          isolatedVmModule: 'isolated-vm',
          maxFindings: 10,
          maxResultBytes: 1000,
        },
        1050,
      );
      let settled = false;
      void pending.then(() => {
        settled = true;
      });
      // The run's own watchdog is not armed yet: its 1 050 ms pass without a result.
      await vi.advanceTimersByTimeAsync(1050);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(RuleErrorCode.SANDBOX_CRASHED);
        expect(result.error.message).toContain('did not start within 10000 ms');
      }
    } finally {
      vi.useRealTimers();
      await sandbox.kill();
    }
  });
});

describe('compile errors', { timeout: 30_000 }, () => {
  it("name the rule text's own line and column", async () => {
    const runner = createPluginRunner();
    try {
      const result = await runner.run('const a = 1;\nreturn [;', []);
      if (result.ok) throw new Error('the rule compiled');
      expect(result.error.code).toBe(RuleErrorCode.COMPILE_ERROR);
      expect(result.error.message).toContain(':2:9]');
    } finally {
      await runner.close();
    }
  });
});

describe('sandbox child on its own', { timeout: 15_000 }, () => {
  const CHILD = fileURLToPath(new URL('./workers/sandbox-child.ts', import.meta.url));
  const children: ChildProcess[] = [];

  afterAll(() => {
    for (const child of children) child.kill('SIGKILL');
  });

  /** The real child with this test as its host. Wait for 'exit': disconnect() suppresses 'close'. */
  function startChild(isolatedVm = 'isolated-vm'): ChildProcess {
    const child = fork(CHILD, [isolatedVm], {
      execArgv: ['--no-node-snapshot'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    children.push(child);
    return child;
  }

  const request = (source: string) => ({
    type: 'run',
    id: 1,
    source,
    windowsJson: '[]',
    timeoutMs: 100,
    memoryLimitMb: 64,
    isolatedVmModule: 'isolated-vm',
    maxFindings: 10,
    maxResultBytes: 1000,
  });

  it('ends when its host is gone, even with a rule stuck in a V8 call', async () => {
    const child = startChild();
    await once(child, 'message');
    const exited = once(child, 'exit');
    // One built-in call that the isolate's timeout cannot interrupt.
    child.send(request('return Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1);'));
    await sleep(500);
    child.disconnect();
    await exited;
  });

  it('prints no error when its host goes away while it is loading', async () => {
    const loader =
      "process.send('loading'); const end = Date.now() + 500; while (Date.now() < end); export default {};";
    const child = startChild(`data:text/javascript,${encodeURIComponent(loader)}`);
    if (child.stderr === null) throw new Error('no stderr pipe');
    const stderr = text(child.stderr);
    await once(child, 'message');
    child.disconnect();
    expect(await stderr).not.toContain('pharn-node-diagnostics sandbox:');
  });

  // On Windows a signal ends the process whatever it handles.
  it.skipIf(process.platform === 'win32')('keeps running after SIGTERM', async () => {
    const child = startChild();
    await once(child, 'message');
    child.kill('SIGTERM');
    const replied = once(child, 'message');
    child.send(request('return [];'));
    expect(await replied).toEqual([
      { type: 'result', id: 1, result: { ok: true, findings: [] } },
      undefined,
    ]);
    child.disconnect();
  });
});
