import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  diagnostics,
  INPUT_ENDED_LINE,
  makeSample,
  openEvents,
  parseSse,
  runCli,
  STARTUP_TIMEOUT_MS,
  startCli,
  STOP_TIMEOUT_MS,
  tempDir,
  waitForExit,
  waitForPort,
  waitForStderr,
  waitForWindow,
  windowsOf,
} from '../../test/support.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';

// `phargus serve --persist <file>`: a serve that restarts on a new commit (a deploy) restores the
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

type Comparison = {
  measure: string;
  verdict: string;
  previous: { commit: string };
  current: { commit: string };
};

/**
 * Runs `serve --persist` over `capture` until the input ends, then returns the commits of the
 * windows and the regression report the dashboard replays to a new client.
 */
async function serveOnce(
  persist: string,
  capture: string,
): Promise<{ commits: unknown[]; regression: Comparison[] | undefined; stderr: string }> {
  const run = startCli(['serve', '--port', '0', '--persist', persist, capture]);
  const port = await waitForPort(run);
  await waitForStderr(run, INPUT_ENDED_LINE, STARTUP_TIMEOUT_MS);
  const events = await openEvents(port);
  await waitForWindow(events, run);
  const commits = windowsOf(events).map((window) => (window as { commit?: unknown }).commit);
  const reports = parseSse(events.body()).filter((event) => event.event === 'regression');
  const latest = reports.at(-1);
  const regression =
    latest === undefined
      ? undefined
      : (JSON.parse(latest.data.join('\n')) as { comparisons: Comparison[] }).comparisons;
  events.request.destroy();
  run.child.kill('SIGTERM');
  const exit = await waitForExit(run, STOP_TIMEOUT_MS);
  expect(exit.code, diagnostics(run)).toBe(0);
  return { commits, regression, stderr: run.stderr() };
}

describe('phargus serve --persist', () => {
  it(
    'keeps the previous commit across a restart on a new commit',
    async () => {
      const dir = tempDir('phargus-serve-persist-');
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

  it('exits 1 before binding when --persist names a directory or a file in a missing one', async () => {
    const dir = tempDir('phargus-serve-persist-bad-');
    const directory = await runCli(['serve', '--port', '0', '--persist', dir]);
    expect(directory.exit.code).toBe(1);
    expect(directory.run.stderr()).toContain(`cannot use --persist ${dir}: not a regular file`);
    expect(directory.run.stderr()).not.toContain('dashboard at');

    const missing = join(dir, 'nope', 'windows.ndjson');
    const orphan = await runCli(['serve', '--port', '0', '--persist', missing]);
    expect(orphan.exit.code).toBe(1);
    expect(orphan.run.stderr()).toContain(
      `cannot use --persist ${missing}: its directory: no such directory`,
    );
  });
});
