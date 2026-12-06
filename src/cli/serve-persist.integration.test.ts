import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  diagnostics,
  INPUT_ENDED_LINE,
  makeSample,
  openEvents,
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
const T0 = Date.now() - 60_000;

afterAll(cleanup, 60_000);

/** A capture of one app process on `commit`: its header, then four one-second windows of samples. */
function writeCapture(
  dir: string,
  name: string,
  pid: number,
  commit: string,
  start: number,
): string {
  const path = join(dir, name);
  const lines = [encodeNdjsonLine({ type: 'header', pid, commit })];
  for (let i = 0; i < 4; i += 1) {
    lines.push(encodeNdjsonLine({ ...makeSample(start + i * 1000 + 100), pid }));
  }
  writeFileSync(path, lines.join(''));
  return path;
}

/** Runs `serve --persist` over `capture` until the input ends, then the windows the dashboard replays. */
async function serveOnce(
  persist: string,
  capture: string,
): Promise<{ commits: unknown[]; stderr: string }> {
  const run = startCli(['serve', '--port', '0', '--persist', persist, capture]);
  const port = await waitForPort(run);
  await waitForStderr(run, INPUT_ENDED_LINE, STARTUP_TIMEOUT_MS);
  const events = await openEvents(port);
  await waitForWindow(events, run);
  const commits = windowsOf(events).map((window) => (window as { commit?: unknown }).commit);
  events.request.destroy();
  run.child.kill('SIGTERM');
  const exit = await waitForExit(run, STOP_TIMEOUT_MS);
  expect(exit.code, diagnostics(run)).toBe(0);
  return { commits, stderr: run.stderr() };
}

describe('phargus serve --persist', () => {
  it(
    'keeps the previous commit across a restart on a new commit',
    async () => {
      const dir = tempDir('phargus-serve-persist-');
      const persist = join(dir, 'windows.ndjson');
      const first = await serveOnce(persist, writeCapture(dir, 'a.ndjson', 101, COMMIT_A, T0));
      expect(first.commits.length).toBeGreaterThan(0);
      expect(new Set(first.commits)).toEqual(new Set([COMMIT_A]));
      expect(first.stderr).toContain(`keeping windows in ${persist} across restarts`);
      expect(first.stderr).toMatch(/collector\.persistDropped=0 collector\.persistFailed=0/);

      const persisted = readFileSync(persist, 'utf8').trim().split('\n');
      expect(persisted.length).toBeGreaterThan(0);
      for (const line of persisted) {
        expect((JSON.parse(line) as { commit?: unknown }).commit).toBe(COMMIT_A);
      }

      // The deploy: a new process on commit B, and a new serve on the same file.
      const second = await serveOnce(
        persist,
        writeCapture(dir, 'b.ndjson', 202, COMMIT_B, T0 + 10_000),
      );
      const firstB = second.commits.indexOf(COMMIT_B);
      expect(firstB).toBeGreaterThan(0);
      expect(second.commits.slice(0, firstB)).toEqual(first.commits);
      expect(new Set(second.commits.slice(firstB))).toEqual(new Set([COMMIT_B]));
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
