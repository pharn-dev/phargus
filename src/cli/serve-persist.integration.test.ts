import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  makeSample,
  openEvents,
  parseSse,
  type SseConnection,
  sleep,
  tempDir,
  windowsOf,
} from '../../test/support.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import { main, type MainIo } from './main.js';

// `pharn-node-diagnostics serve --persist <file>`: a serve that restarts on a new commit (a deploy) restores the
// previous commit's windows from the file, so commit-aware signals have something to compare with.

const TEST_TIMEOUT_MS = 120_000;
const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);
const T0 = Date.now() - 120_000;
/** Windows per capture: past the 20 each commit needs before the regression report compares it. */
const WINDOWS = 25;

afterAll(cleanup, 60_000);

/** An error the agent reports from `fn`; its signature is the class and the frame. */
function errorLine(pid: number, timestamp: number, fn: string): string {
  return encodeNdjsonLine({
    type: 'error',
    pid,
    timestamp,
    origin: 'handled',
    class: 'TypeError',
    frames: [{ file: '/srv/app/dist/handlers.js', line: 10, column: 5, function: fn }],
  });
}

/**
 * A capture of one app process on `commit`: its header, 100 requests (enough for the new-since-commit
 * alert), one error from each of `errorsFrom`, then WINDOWS one-second windows of samples whose
 * event-loop p99 is `p99Ns`.
 */
function writeCapture(
  dir: string,
  name: string,
  pid: number,
  commit: string,
  start: number,
  errorsFrom: readonly string[],
  p99Ns: number,
): string {
  const path = join(dir, name);
  const lines = [encodeNdjsonLine({ type: 'header', pid, commit })];
  for (let i = 0; i < 100; i += 1) {
    lines.push(
      encodeNdjsonLine({
        type: 'span',
        traceId: String(pid).padStart(32, '0'),
        spanId: (i + 1).toString(16).padStart(16, '0'),
        name: 'GET /users',
        method: 'GET',
        path: '/users',
        statusCode: 200,
        startTimeMs: start + 10,
        durationNs: 1_500_000,
      }),
    );
  }
  for (const fn of errorsFrom) {
    lines.push(errorLine(pid, start + 20, fn));
  }
  for (let i = 0; i < WINDOWS; i += 1) {
    const sample = makeSample(start + i * 1000 + 100);
    const eventLoop = { ...(sample['eventLoop'] as object), max: p99Ns, p99: p99Ns };
    lines.push(encodeNdjsonLine({ ...sample, eventLoop, pid }));
  }
  writeFileSync(path, lines.join(''));
  return path;
}

const URL_LINE = /^dashboard at http:\/\/127\.0\.0\.1:(\d+)$/;
const INPUT_ENDED = 'input ended; still serving the collected data (Ctrl-C to stop)';
const WAIT_MS = 20_000;

/**
 * Runs `main(argv)` in this process (so a test can stop it with a SIGTERM on every platform) and
 * returns its stderr lines, the dashboard port once it listens (-1 if it exits first), and a stop.
 */
function serve(argv: readonly string[]): {
  lines: string[];
  port: Promise<number>;
  exited: Promise<number>;
  stop: () => Promise<number>;
} {
  const signals = new EventEmitter();
  const lines: string[] = [];
  let onUrl: (port: number) => void = () => undefined;
  const started = new Promise<number>((resolve) => {
    onUrl = resolve;
  });
  const io: MainIo = {
    env: {},
    stdin: () => new PassThrough(),
    output: () => new PassThrough(),
    signals,
    write: (text) => {
      lines.push(text);
      const match = URL_LINE.exec(text);
      if (match?.[1] !== undefined) onUrl(Number(match[1]));
    },
    forceExit: (code) => {
      throw new Error(`forced exit ${String(code)}: ${lines.join('\n')}`);
    },
    stdout: () => undefined,
  };
  const exited = main(argv, io);
  return {
    lines,
    port: Promise.race([started, exited.then(() => -1)]),
    exited,
    stop: () => {
      signals.emit('SIGTERM');
      return exited;
    },
  };
}

async function waitUntil(done: () => boolean, what: () => string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what()}`);
    await sleep(20);
  }
}

type Comparison = {
  measure: string;
  verdict: string;
  previous: { commit: string };
  current: { commit: string };
};

/**
 * Runs `serve --persist` over `capture` until the input ends and stops it, then returns the commits
 * of the windows and the regression report the dashboard replayed to a new client.
 */
async function serveOnce(
  persist: string,
  capture: string,
): Promise<{ commits: unknown[]; regression: Comparison[] | undefined; stderr: string }> {
  const served = serve(['serve', '--port', '0', '--persist', persist, capture]);
  let events: SseConnection | undefined;
  let stopped = false;
  try {
    const port = await served.port;
    expect(port, served.lines.join('\n')).toBeGreaterThan(0);
    await waitUntil(
      () => served.lines.includes(INPUT_ENDED),
      () => `the input to end:\n${served.lines.join('\n')}`,
    );
    const connection = await openEvents(port);
    events = connection;
    await waitUntil(
      () => windowsOf(connection).length > 0,
      () => `a window event:\n${connection.body()}`,
    );
    const commits = windowsOf(connection).map((window) => (window as { commit?: unknown }).commit);
    const latest = parseSse(connection.body())
      .filter((event) => event.event === 'regression')
      .at(-1);
    const regression =
      latest === undefined
        ? undefined
        : (JSON.parse(latest.data.join('\n')) as { comparisons: Comparison[] }).comparisons;
    connection.request.destroy();
    stopped = true;
    expect(await served.stop(), served.lines.join('\n')).toBe(0);
    return { commits, regression, stderr: served.lines.join('\n') };
  } finally {
    // A failed wait or assertion still stops this in-process server and its event stream.
    events?.request.destroy();
    if (!stopped) await served.stop();
  }
}

describe('pharn-node-diagnostics serve --persist', () => {
  it(
    'keeps the previous commit across a restart on a new commit',
    async () => {
      const dir = tempDir('pharn-node-diagnostics-serve-persist-');
      const persist = join(dir, 'windows.ndjson');
      const first = await serveOnce(
        persist,
        writeCapture(dir, 'a.ndjson', 101, COMMIT_A, T0, ['oldHandler'], 10_000_000),
      );
      expect(first.commits.length).toBeGreaterThan(0);
      expect(new Set(first.commits)).toEqual(new Set([COMMIT_A]));
      expect(first.stderr).toContain(`keeping windows in ${persist} across restarts`);
      expect(first.stderr).toMatch(/collector\.persistDropped=0 collector\.persistFailed=0/);
      // The first commit is the baseline: nothing is new on it, and nothing to compare it with.
      expect(first.stderr).not.toContain('new-since-commit');
      expect(first.regression).toBeUndefined();

      const persisted = readFileSync(persist, 'utf8').trim().split('\n');
      expect(persisted.length).toBeGreaterThan(0);
      for (const line of persisted) {
        expect((JSON.parse(line) as { commit?: unknown }).commit).toBe(COMMIT_A);
      }

      // The deploy: a new process on commit B, and a new serve on the same file.
      const second = await serveOnce(
        persist,
        writeCapture(
          dir,
          'b.ndjson',
          202,
          COMMIT_B,
          T0 + 60_000,
          ['oldHandler', 'newHandler'],
          30_000_000,
        ),
      );
      const firstB = second.commits.indexOf(COMMIT_B);
      expect(firstB).toBeGreaterThan(0);
      expect(second.commits.slice(0, firstB)).toEqual(first.commits);
      expect(new Set(second.commits.slice(firstB))).toEqual(new Set([COMMIT_B]));
      // Only the error commit A never raised is new on B: the restored windows remembered the other.
      const alerts = second.stderr.split('\n').filter((line) => line.includes('new-since-commit'));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain(`first seen on commit ${COMMIT_B} (not on ${COMMIT_A})`);
      // The regression report compares B with the restored windows of A: p99 rose 10 ms -> 30 ms.
      const p99 = second.regression?.find((c) => c.measure === 'eventLoop.p99');
      expect(p99, second.stderr).toMatchObject({
        verdict: 'regression',
        previous: { commit: COMMIT_A },
        current: { commit: COMMIT_B },
      });
    },
    TEST_TIMEOUT_MS,
  );

  it('exits 1 before binding when --persist is not a file in an existing directory', async () => {
    const dir = tempDir('pharn-node-diagnostics-serve-persist-bad-');
    const file = join(dir, 'file');
    writeFileSync(file, '');
    const cases: Array<[string, string]> = [
      [dir, `cannot use --persist ${dir}: not a regular file`],
      [
        join(dir, 'nope', 'windows.ndjson'),
        `cannot use --persist ${join(dir, 'nope', 'windows.ndjson')}: its directory: no such directory`,
      ],
      // Under a regular file: ENOTDIR on POSIX, a parent that is not a directory on Windows.
      [join(file, 'windows.ndjson'), `cannot use --persist ${join(file, 'windows.ndjson')}: `],
    ];
    for (const [path, message] of cases) {
      const served = serve(['serve', '--port', '0', '--persist', path]);
      expect(await served.exited).toBe(1);
      expect(served.lines.join('\n')).toContain(message);
      expect(served.lines.join('\n')).not.toContain('dashboard at');
    }
  });
});
