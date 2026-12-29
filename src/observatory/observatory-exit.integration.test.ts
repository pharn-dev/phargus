import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  diagnostics,
  RUN_TIMEOUT_MS,
  startNode,
  waitForExit,
} from '../../test/support.js';
import { startIntake } from '../pharn/fixtures/intake.js';
import {
  COMMIT,
  fixture,
  groupsOf,
  observedEnv,
  pharnNodeDiagnosticsLines,
  REQUIRE_OBSERVATORY,
  TEST_TIMEOUT_MS,
  waitForSending,
} from './fixtures/observed.js';

// Every way a process can end after an error: the error arrives exactly once, before the process is
// gone, and the exit code is the app's. No signals: Windows ends a process on one without its handlers.

afterAll(cleanup, 60_000);

describe('the last errors of a process that ends', () => {
  it.each([
    ['a crash before the agent has read its config', 'startup', 1, 'uncaught'],
    ['an unhandled rejection', 'rejection', 1, 'rejection'],
    ['a handler that exits at once', 'exit-now', 3, 'uncaught'],
    ['a handler that exits 5 ms later', 'exit-later', 4, 'uncaught'],
    ['a handler that survives the error, then close()', 'close', 5, 'uncaught'],
    ['captureError, then nothing left to do', 'handled', 0, 'handled'],
  ])(
    '%s: the error arrives once and the exit code is kept',
    async (_name, way, code, origin) => {
      const intake = await startIntake();
      try {
        const run = startNode(
          [...REQUIRE_OBSERVATORY, fixture('exit-app.cjs'), way],
          observedEnv(intake),
        );
        if (way !== 'startup') await waitForSending(run);
        run.child.stdin.end();
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);
        expect(exit.code, diagnostics(run)).toBe(code);
        expect(groupsOf(intake), diagnostics(run)).toMatchObject([
          { class: 'RangeError', origin, commit: COMMIT, count: 1 },
        ]);
        expect(groupsOf(intake)[0]?.frames[0]).toMatchObject({
          inApp: true,
          path: 'src/observatory/fixtures/exit-app.cjs',
        });
        expect(run.stdout()).toBe('');
        expect(
          pharnNodeDiagnosticsLines(run).filter((line) => line.includes('could be sent')),
        ).toEqual([]);
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
