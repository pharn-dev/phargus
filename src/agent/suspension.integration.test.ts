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

const dir = tempDir('pharn-node-diagnostics-suspension-');

function writeApp(name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
}

const IDLE = writeApp('idle.mjs', 'setInterval(() => {}, 1000);\n');

// Starts a 1.5 s synchronous loop 1.2 s in, says on stderr when it began and ended, then idles.
const BUSY = writeApp(
  'busy.mjs',
  `setTimeout(() => {
  const start = Date.now();
  const end = start + 1500;
  while (Date.now() < end) {
    // spin
  }
  process.stderr.write('busy-loop ' + String(start) + ' ' + String(Date.now()) + '\\n');
}, 1200);
setInterval(() => {}, 1000);
`,
);

const BUSY_LOOP = /busy-loop (\d+) (\d+)/;

// Reading the event-loop histogram resets it, and the stall a loop starts before the histogram's
// 10 ms timer next fires is not recorded (LIMITS.md: up to 10 ms, about 16 ms on Windows, more on a
// loaded runner). When the busy loop's timer and a read fall due together, the loop starts right
// after the read and the run proves nothing, so it is run again.
const BLIND_WINDOW_MS = 30;
const MAX_ATTEMPTS = 8;
const BUSY_TEST_TIMEOUT_MS = 120_000;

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
 * no sample of the run may be a suspension. A run whose loop began within BLIND_WINDOW_MS after a
 * read is started again, up to MAX_ATTEMPTS runs.
 */
async function expectBusyLoopIsDelay(extraEnv: Record<string, string>): Promise<void> {
  const blind: string[] = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const run = start(BUSY, extraEnv);
    const loop = (): { start: number; end: number } | undefined => {
      const match = BUSY_LOOP.exec(run.stderr());
      return match === null ? undefined : { start: Number(match[1]), end: Number(match[2]) };
    };
    const after = (): AgentSampleLine[] => {
      const ended = loop()?.end;
      return ended === undefined
        ? []
        : samplesOf(run).filter((sample) => sample.timestamp >= ended);
    };
    await waitFor(
      () => after().length >= 2 || run.exitInfo() !== undefined,
      30_000,
      () => diagnostics(run),
    );
    const samples = samplesOf(run);
    const began = loop()?.start;
    const message = `samples:\n${summary(samples)}\nbusy loop ${JSON.stringify(loop() ?? null)}\n${run.stderr()}`;
    expect(run.exitInfo(), message).toBeUndefined();
    if (
      began !== undefined &&
      samples.some(
        (sample) => sample.timestamp <= began && began - sample.timestamp < BLIND_WINDOW_MS,
      )
    ) {
      blind.push(`attempt ${String(attempt)}: ${message}`);
      run.child.kill();
      continue;
    }
    const [delayed] = after() as [AgentSampleLine];
    expect(delayed.eventLoop.max, message).toBeGreaterThanOrEqual(ONE_SECOND_NS);
    expect(
      samples.filter((sample) => sample.suspendedMs !== undefined),
      message,
    ).toEqual([]);
    return;
  }
  expect.fail(
    `every busy loop began within ${String(BLIND_WINDOW_MS)} ms after a read:\n${blind.join('\n')}`,
  );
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
      const run = start(IDLE, { PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '100' });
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
    BUSY_TEST_TIMEOUT_MS,
  );

  it(
    'a 1.5 s busy loop at a 100 ms interval passes the 1 s gap bound and is still event-loop delay',
    async () => {
      await expectBusyLoopIsDelay({ PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '100' });
    },
    BUSY_TEST_TIMEOUT_MS,
  );
});
