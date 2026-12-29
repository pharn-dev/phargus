import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  diagnostics,
  RUN_TIMEOUT_MS,
  startNode,
  waitFor,
  waitForExit,
} from '../../test/support.js';
import { schemaErrors, startIntake } from '../pharn/fixtures/intake.js';
import { writeExpressApp } from './fixtures/express-app.js';
import {
  bodiesOf,
  COMMIT,
  groupsOf,
  KEY,
  observedEnv,
  pharnNodeDiagnosticsLines,
  request,
  TEST_TIMEOUT_MS,
  trafficOf,
  waitForNumber,
  waitForSending,
} from './fixtures/observed.js';

// CORE-1126 "done when": an Express app started with the documented command, and only a key, a test
// intake's address and a commit, crashes; the intake gets the error with its source lines.

afterAll(cleanup, 60_000);

describe('an Express app under pharn-node-diagnostics/observatory', () => {
  it.each([
    ['--import', 'esm'],
    ['--require', 'cjs'],
  ] as const)(
    '%s (%s app): an uncaught error reaches the intake with mapped in-app frames and the commit',
    async (flag, format) => {
      const intake = await startIntake();
      try {
        const app = writeExpressApp(format);
        const run = startNode(
          [flag, 'pharn-node-diagnostics/observatory', app.entry],
          observedEnv(intake),
          app.root,
        );
        const port = await waitForNumber(run, 'port');
        await waitForSending(run);
        expect(await request(port, '/health')).toBe(200);
        // The interval's send: the request was counted while the app runs.
        await waitFor(
          () => trafficOf(intake) === 1,
          RUN_TIMEOUT_MS,
          () => diagnostics(run),
        );
        expect(await request(port, '/orders/1')).toBe('closed');
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);

        expect(exit.code, diagnostics(run)).toBe(1);
        expect(run.stdout()).toBe('');
        expect(run.stderr()).toContain('RangeError: cannot load order 1');
        expect(pharnNodeDiagnosticsLines(run)).toHaveLength(1);
        for (const body of bodiesOf(intake)) expect(schemaErrors(body)).toEqual([]);
        const groups = groupsOf(intake);
        expect(groups).toHaveLength(1);
        expect(groups[0]).toMatchObject({
          class: 'RangeError',
          origin: 'uncaught',
          commit: COMMIT,
          count: 1,
        });
        expect(groups[0]?.frames[0]).toMatchObject({
          inApp: true,
          path: 'src/server.ts',
          line: app.throwLine,
          function: 'loadOrder',
        });
        expect(groups[0]?.frames[0]).not.toHaveProperty('unmapped');
        expect(bodiesOf(intake).flatMap((body) => body.traffic ?? [])[0]).toMatchObject({
          commit: COMMIT,
        });
        const sent = intake.requests.map((received) => received.body).join('\n');
        for (const secret of ['cannot load', '/orders', 'hunter2', app.root, KEY]) {
          expect(sent).not.toContain(secret);
        }
        expect(run.stderr()).not.toContain(KEY);
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
