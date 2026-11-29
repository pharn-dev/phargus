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

// Starts a 1.5 s synchronous loop 1.2 s in, says on stderr when it ended, then idles.
const BUSY = writeApp(
  'busy.mjs',
  `setTimeout(() => {
  const end = Date.now() + 1500;
  while (Date.now() < end) {
    // spin
  }
  process.stderr.write('busy-loop-ended ' + String(Date.now()) + '\\n');
}, 1200);
setInterval(() => {}, 1000);
`,
);

const BUSY_ENDED = /busy-loop-ended (\d+)/;

/** One line per sample, for failure messages: timestamp, event-loop max in ms, suspendedMs. */
function summary(samples: readonly AgentSampleLine[]): string {
  return samples
    .map(
      (sample) =>
        `${String(sample.timestamp)} max=${String(Math.round(sample.eventLoop.max / 1e6))}ms` +
        (sample.suspendedMs === undefined ? '' : ` suspendedMs=${String(sample.suspendedMs)}`),
    )
    .join('\n');
}

/**
 * Runs BUSY and waits until the loop has ended and two samples were taken after it. The first of
 * them is the one the loop delayed: it must carry the stall as event-loop delay (max >= 1 s), and
 * no sample of the run may be a suspension.
 */
async function expectBusyLoopIsDelay(extraEnv: Record<string, string>): Promise<void> {
  const run = start(BUSY, extraEnv);
  const endedAt = (): number | undefined => {
    const match = BUSY_ENDED.exec(run.stderr());
    return match === null ? undefined : Number(match[1]);
  };
  const after = (): AgentSampleLine[] => {
    const ended = endedAt();
    return ended === undefined ? [] : samplesOf(run).filter((sample) => sample.timestamp >= ended);
  };
  await waitFor(
    () => after().length >= 2 || run.exitInfo() !== undefined,
    30_000,
    () => diagnostics(run),
  );
  const samples = samplesOf(run);
  const message = `samples:\n${summary(samples)}\nbusy loop ended at ${String(endedAt())}\n${run.stderr()}`;
  expect(run.exitInfo(), message).toBeUndefined();
  const [delayed] = after() as [AgentSampleLine];
  expect(delayed.eventLoop.max, message).toBeGreaterThanOrEqual(ONE_SECOND_NS);
  expect(
    samples.filter((sample) => sample.suspendedMs !== undefined),
    message,
  ).toEqual([]);
}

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
      // Stop it while its event loop waits, as a suspended instance does: mid-interval, 40 ms after
      // a sample line. A process stopped inside a callback shows the stop as delay (LIMITS.md).
      const seen = samplesOf(run).length;
      await waitFor(
        () => samplesOf(run).length > seen,
        30_000,
        () => diagnostics(run),
      );
      await sleep(40);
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
      const message = `stopped at ${String(stoppedAt)}; samples:\n${summary(samplesOf(run))}`;
      expect(resumed.suspendedMs ?? 0, message).toBeGreaterThanOrEqual(2500);
      expect(resumed.eventLoop.max, message).toBeLessThanOrEqual(ONE_SECOND_NS);
      expect(resumed.eventLoop.p99, message).toBeLessThanOrEqual(ONE_SECOND_NS);
      expect(resumed.eventLoop.mean, message).toBeLessThanOrEqual(ONE_SECOND_NS);
      expect(next.suspendedMs, message).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a real 1.5 s busy loop at the default interval is event-loop delay, not a suspension',
    async () => {
      await expectBusyLoopIsDelay({});
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a 1.5 s busy loop at a 100 ms interval passes the 1 s gap bound and is still event-loop delay',
    async () => {
      await expectBusyLoopIsDelay({ PHARGUS_INTERVAL_MS: '100' });
    },
    TEST_TIMEOUT_MS,
  );
});
