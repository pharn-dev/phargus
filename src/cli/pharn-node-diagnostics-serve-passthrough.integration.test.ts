import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { type ClientRequest, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BIN,
  cleanup,
  cliEnv as cleanEnv,
  INPUT_ENDED_LINE,
  repoRoot,
  sleep,
  STOP_TIMEOUT_MS,
  tempDir,
  track,
  URL_LINE,
  writeStdin as write,
  type Proc,
} from '../../test/support.js';

const AGENT_ENTRY = join(repoRoot, 'dist', 'esm', 'agent', 'auto.js');

const WAIT_MS = 60_000;
const TEST_TIMEOUT_MS = 300_000;

const COUNTS_LINE =
  /counts: decoder\.invalid=(\d+) decoder\.oversized=(\d+) decoder\.foreign=(\d+) collector\.ignored=(\d+) dashboard\.droppedEvents=(\d+) passthrough\.dropped=(\d+)/;

const procs: Proc[] = [];
const connections: ClientRequest[] = [];

/**
 * Spawns a node process. `stdout: 'read'` collects its stdout, `'never-read'` leaves the pipe
 * unread (it fills and stays full), and `'closed'` closes the read end at once.
 */
function startProc(
  args: readonly string[],
  stdout: 'read' | 'never-read' | 'closed' = 'read',
  env: NodeJS.ProcessEnv = cleanEnv(),
  cwd: string = repoRoot,
): Proc {
  const child = spawn(process.execPath, [...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const proc = track(child, stdout);
  procs.push(proc);
  return proc;
}

function startCli(args: readonly string[], stdout: 'read' | 'never-read' | 'closed' = 'read') {
  return startProc([BIN, 'serve', '--port', '0', ...args], stdout);
}

function diagnostics(proc: Proc): string {
  return `stdout:\n${proc.stdout().slice(0, 4000)}\nstderr:\n${proc.stderr()}\nexit: ${JSON.stringify(proc.exitInfo() ?? null)}`;
}

async function waitFor<T>(what: string, proc: Proc, probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}\n${diagnostics(proc)}`);
    }
    await sleep(25);
  }
}

function waitForStderr(proc: Proc, pattern: RegExp): Promise<RegExpExecArray> {
  return waitFor(String(pattern), proc, () => pattern.exec(proc.stderr()) ?? undefined);
}

/** Waits for the input-ended line and the counts line after it; returns the counts by name. */
async function countsAtInputEnd(proc: Proc): Promise<Record<string, number>> {
  await waitForStderr(proc, INPUT_ENDED_LINE);
  const match = await waitForStderr(proc, COUNTS_LINE);
  const [invalid, oversized, foreign, ignored, droppedEvents, dropped] = match.slice(1).map(Number);
  return {
    invalid: invalid ?? -1,
    oversized: oversized ?? -1,
    foreign: foreign ?? -1,
    ignored: ignored ?? -1,
    droppedEvents: droppedEvents ?? -1,
    dropped: dropped ?? -1,
  };
}

/** Opens GET /events and resolves once a `window` event has arrived. */
function firstWindow(port: number): Promise<void> {
  return new Promise((done, fail) => {
    let body = '';
    const request = httpRequest(
      { host: '127.0.0.1', port, path: '/events', method: 'GET', agent: false },
      (response) => {
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
          if (/^event: window$/m.test(body)) {
            clearTimeout(timer);
            done();
          }
        });
      },
    );
    connections.push(request);
    const timer = setTimeout(() => {
      request.destroy();
      fail(new Error(`no window event within ${String(WAIT_MS)} ms; SSE body:\n${body}`));
    }, WAIT_MS);
    request.on('error', (err) => {
      clearTimeout(timer);
      fail(err);
    });
    request.end();
  });
}

async function stop(proc: Proc): Promise<void> {
  if (proc.exitInfo() !== undefined) return;
  proc.child.stdout.destroy();
  proc.child.kill('SIGTERM');
  const timedOut = await Promise.race([
    proc.exited.then(() => false),
    sleep(STOP_TIMEOUT_MS).then(() => true),
  ]);
  if (timedOut) {
    proc.child.kill('SIGKILL');
    await proc.exited;
  }
}

afterAll(async () => {
  for (const request of connections) request.destroy();
  for (const proc of procs) await stop(proc);
  await cleanup();
}, 60_000);

const BASE_MS = 1_700_000_000_000;

/** One agent sample line, the shape the agent writes. */
function sampleLine(timestamp: number): string {
  return `${JSON.stringify({
    timestamp,
    eventLoop: { min: 1, max: 20, mean: 10, p50: 9, p99: 18 },
    memory: { heapUsed: 1000, heapTotal: 4000, rss: 9000, external: 0, arrayBuffers: 0 },
    gc: { count: 1, totalPause: 3, maxPause: 3 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
  })}\n`;
}

/** 1,000 alternating plain-text and JSON log lines, with agent samples between them. */
function mixedInput(): { input: string; logLines: string[] } {
  const logLines: string[] = [];
  let input = '';
  for (let index = 0; index < 1000; index += 1) {
    const line =
      index % 2 === 0
        ? `GET /users/${String(index)} 200 3ms`
        : JSON.stringify({ level: 30, time: BASE_MS + index, msg: `log ${String(index)}` });
    logLines.push(line);
    input += `${line}\n`;
    if (index % 100 === 0) input += sampleLine(BASE_MS + index * 10);
  }
  return { input, logLines };
}

describe('pharn-node-diagnostics serve: passthrough of the app output', () => {
  it(
    "AC: with the README pipeline, each line the app writes to stdout appears on serve's stdout with the same text, and no agent line does",
    async () => {
      const appLines = [
        'server listening on http://127.0.0.1:3000',
        JSON.stringify({ level: 30, msg: 'request completed', pid: 42 }),
        'GET /users 200 12ms',
        JSON.stringify({ type: 'log', msg: 'typed json log' }),
        '[1,2,3]',
        '42',
        JSON.stringify({ level: 40, msg: 'slow query' }),
        'warning: cache miss for key "users"',
      ];
      const appSource = [
        `const lines = ${JSON.stringify(appLines)};`,
        'let n = 0;',
        'const timer = setInterval(() => {',
        '  console.log(lines[n++]);',
        '  if (n === lines.length) clearInterval(timer);',
        '}, 100);',
        'setInterval(() => undefined, 1000);',
      ].join('\n');
      const appDir = tempDir('pharn-node-diagnostics-passthrough-app-');

      const cli = startCli([]);
      const app = startProc(
        ['--import', pathToFileURL(AGENT_ENTRY).href, '-e', appSource],
        'never-read',
        cleanEnv(),
        appDir,
      );
      void pipeline(app.child.stdout, cli.child.stdin).catch(() => undefined);

      const port = Number((await waitForStderr(cli, URL_LINE))[1]);
      await firstWindow(port);
      const expected = `${appLines.join('\n')}\n`;
      await waitFor('every app line on stdout', cli, () =>
        cli.stdout().length >= expected.length ? true : undefined,
      );
      // Let a few more agent samples pass through before comparing.
      await sleep(1500);

      expect(cli.stdout(), diagnostics(cli)).toBe(expected);
      await stop(app);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'AC: 1,000 alternating plain-text and JSON log lines come out in input order; an oversized line is not echoed and is counted',
    async () => {
      const { input, logLines } = mixedInput();
      const long = `too long ${'x'.repeat(5000)}`;

      const cli = startCli(['--max-line-bytes', '4096']);
      await waitForStderr(cli, URL_LINE);
      await write(cli, `${input}${long}\n`);
      cli.child.stdin.end();
      const counts = await countsAtInputEnd(cli);
      await waitFor('the passed-through lines', cli, () =>
        cli.stdout().split('\n').length > logLines.length ? true : undefined,
      );

      expect(cli.stdout(), diagnostics(cli)).toBe(`${logLines.join('\n')}\n`);
      expect(counts, diagnostics(cli)).toMatchObject({
        invalid: 500,
        oversized: 1,
        foreign: 500,
        ignored: 0,
        dropped: 0,
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'AC: --no-passthrough prints nothing to stdout, and neither does a file input by default',
    async () => {
      const { input } = mixedInput();
      const dir = tempDir('pharn-node-diagnostics-passthrough-file-');
      const capture = join(dir, 'capture.ndjson');
      writeFileSync(capture, input);

      const off = startCli(['--no-passthrough']);
      await waitForStderr(off, URL_LINE);
      await write(off, input);
      off.child.stdin.end();
      const offCounts = await countsAtInputEnd(off);

      const file = startCli([capture]);
      const fileCounts = await countsAtInputEnd(file);
      await sleep(200);

      expect(off.stdout(), diagnostics(off)).toBe('');
      expect(offCounts.foreign, diagnostics(off)).toBe(500);
      expect(file.stdout(), diagnostics(file)).toBe('');
      expect(fileCounts.foreign, diagnostics(file)).toBe(500);
    },
    TEST_TIMEOUT_MS,
  );

  // On Windows Node writes stdout pipes synchronously, so a reader that never reads blocks the
  // process (docs/LIMITS.md, "A stuck stdout reader blocks pharn-node-diagnostics serve on Windows").
  it.skipIf(process.platform === 'win32')(
    'AC: with stdout piped to a reader that never reads, lines past 1 MiB pending are dropped and counted, and the dashboard keeps receiving windows',
    async () => {
      const total = 4000;
      let input = '';
      for (let index = 0; index < total; index += 1) {
        input += `${String(index).padStart(6, '0')} ${'y'.repeat(993)}\n`;
        if (index % 400 === 0) input += sampleLine(BASE_MS + index * 10);
      }

      const cli = startCli([], 'never-read');
      const port = Number((await waitForStderr(cli, URL_LINE))[1]);
      await write(cli, input);
      cli.child.stdin.end();
      const counts = await countsAtInputEnd(cli);

      expect(counts.invalid, diagnostics(cli)).toBe(total);
      // At most about 1 MiB waits in the process plus the pipe's own buffers; the rest is dropped.
      expect(counts.dropped, diagnostics(cli)).toBeGreaterThanOrEqual(total - 1500);
      await firstWindow(port);
      expect(cli.exitInfo(), diagnostics(cli)).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'AC: with stdout closed, passthrough stops with one stderr line and the server keeps running',
    async () => {
      const cli = startCli([], 'closed');
      const port = Number((await waitForStderr(cli, URL_LINE))[1]);
      for (let round = 0; round < 5; round += 1) {
        await write(cli, `log line ${String(round)}\n${sampleLine(BASE_MS + round * 400)}`);
        await sleep(50);
      }
      cli.child.stdin.end();
      await countsAtInputEnd(cli);

      const stopped = cli.stderr().match(/^pharn-node-diagnostics: passthrough stopped.*$/gm) ?? [];
      expect(stopped, diagnostics(cli)).toHaveLength(1);
      expect(stopped[0], diagnostics(cli)).toContain('EPIPE');
      await firstWindow(port);
      expect(cli.exitInfo(), diagnostics(cli)).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});
