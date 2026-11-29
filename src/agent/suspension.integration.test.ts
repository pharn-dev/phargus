import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  cliEnv,
  diagnostics,
  repoRoot,
  sleep,
  startNode,
  tempDir,
  waitFor,
  type Proc,
} from '../../test/support.js';
import type { AgentSampleLine } from './span-record.js';

// A process that is stopped (SIGSTOP, a paused container, a suspended serverless instance) runs
// no timer, so the event-loop histogram's own timer is late by the whole stop. The agent reports
// that as a suspension, not as event-loop delay. A busy loop also makes the timer late, and must
// stay event-loop delay.

const ENTRY = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
const ONE_SECOND_NS = 1_000_000_000;
const TEST_TIMEOUT_MS = 60_000;

afterAll(cleanup, 60_000);

const dir = tempDir('phargus-suspension-');

function writeApp(name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
}

const IDLE = writeApp('idle.mjs', 'setInterval(() => {}, 1000);\n');

// Starts a 1.5 s synchronous loop 1.2 s in, then idles.
const BUSY = writeApp(
  'busy.mjs',
  `setTimeout(() => {
  const end = Date.now() + 1500;
  while (Date.now() < end) {
    // spin
  }
}, 1200);
setInterval(() => {}, 1000);
`,
);

function samplesOf(run: Proc): AgentSampleLine[] {
  return run
    .stdout()
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line['type'] === undefined && 'eventLoop' in line) as AgentSampleLine[];
}

function start(app: string, extraEnv: Record<string, string> = {}): Proc {
  return startNode(['--import', ENTRY, app], cliEnv(extraEnv), dir);
}

describe('agent — a stopped process is not reported as event-loop delay', () => {
  it.skipIf(process.platform === 'win32')(
    'SIGSTOP for 3 s, then SIGCONT: the first sample after the resume has suspendedMs >= 2500 and no event-loop delay above 1 s',
    async () => {
      const run = start(IDLE, { PHARGUS_INTERVAL_MS: '100' });
      await waitFor(
        () => samplesOf(run).length >= 3,
        30_000,
        () => diagnostics(run),
      );
      const stoppedAt = Date.now();
      run.child.kill('SIGSTOP');
      try {
        await sleep(3000);
      } finally {
        run.child.kill('SIGCONT');
      }
      // A sample stamped well after the stop began was taken after the resume.
      const afterResume = (): AgentSampleLine[] =>
        samplesOf(run).filter((sample) => sample.timestamp >= stoppedAt + 1000);
      await waitFor(
        () => afterResume().length >= 2,
        30_000,
        () => diagnostics(run),
      );
      const [resumed, next] = afterResume() as [AgentSampleLine, AgentSampleLine];
      expect(resumed.suspendedMs, diagnostics(run)).toBeGreaterThanOrEqual(2500);
      expect(resumed.eventLoop.max).toBeLessThanOrEqual(ONE_SECOND_NS);
      expect(resumed.eventLoop.p99).toBeLessThanOrEqual(ONE_SECOND_NS);
      expect(resumed.eventLoop.mean).toBeLessThanOrEqual(ONE_SECOND_NS);
      expect(next.suspendedMs).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a real 1.5 s busy loop at the default interval is event-loop delay, not a suspension',
    async () => {
      const run = start(BUSY);
      const stalled = (): AgentSampleLine | undefined =>
        samplesOf(run).find((sample) => sample.eventLoop.max >= ONE_SECOND_NS);
      await waitFor(
        () => stalled() !== undefined,
        30_000,
        () => diagnostics(run),
      );
      expect(samplesOf(run).filter((sample) => sample.suspendedMs !== undefined)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a 1.5 s busy loop at a 100 ms interval passes the 1 s gap bound and is still event-loop delay',
    async () => {
      const run = start(BUSY, { PHARGUS_INTERVAL_MS: '100' });
      const stalled = (): AgentSampleLine | undefined =>
        samplesOf(run).find((sample) => sample.eventLoop.max >= ONE_SECOND_NS);
      await waitFor(
        () => stalled() !== undefined,
        30_000,
        () => diagnostics(run),
      );
      expect(samplesOf(run).filter((sample) => sample.suspendedMs !== undefined)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );
});
