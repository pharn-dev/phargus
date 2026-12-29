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
import {
  bodiesOf,
  COMMIT,
  fixture,
  groupsOf,
  IMPORT_OBSERVATORY,
  observedEnv,
  REQUIRE_OBSERVATORY,
  request,
  TEST_TIMEOUT_MS,
  waitForNumber,
  waitForSending,
} from './fixtures/observed.js';

// CORE-1151: `reportNextError` in a process under the observatory. The app has the key in its
// environment, so both could send the error: the observatory's thread does while its agent takes
// errors, and `reportNextError` does once that agent has stopped.

afterAll(cleanup, 60_000);

describe('reportNextError under pharn-node-diagnostics/observatory', () => {
  it.each([
    ['ESM', IMPORT_OBSERVATORY],
    ['CommonJS', REQUIRE_OBSERVATORY],
  ] as const)(
    'one failed request reaches the intake as one error, without its route or path (%s preload)',
    async (_format, preload) => {
      const intake = await startIntake();
      try {
        const run = startNode([...preload, fixture('next-app.mjs')], observedEnv(intake));
        const port = await waitForNumber(run, 'port');
        await waitForSending(run);
        expect(await request(port, '/blog/hello')).toBe(500);
        await waitFor(
          () => groupsOf(intake).length > 0,
          RUN_TIMEOUT_MS,
          () => diagnostics(run),
        );
        // The exit sends whatever is left, so a second report would be here by its end.
        run.child.stdin.end();
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);

        expect(exit.code, diagnostics(run)).toBe(0);
        const groups = groupsOf(intake);
        expect(groups).toHaveLength(1);
        expect(groups[0]).toMatchObject({
          class: 'RangeError',
          origin: 'handled',
          commit: COMMIT,
          count: 1,
        });
        for (const body of bodiesOf(intake)) expect(schemaErrors(body)).toEqual([]);
        const sent = intake.requests.map((received) => received.body).join('\n');
        for (const text of ['slug', 'hello', 'route', 'cannot render']) {
          expect(sent).not.toContain(text);
        }
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'after close() a failed request reaches the intake once, sent by reportNextError itself',
    async () => {
      const intake = await startIntake();
      try {
        const run = startNode(
          [...IMPORT_OBSERVATORY, fixture('next-app.mjs')],
          observedEnv(intake),
        );
        const port = await waitForNumber(run, 'port');
        await waitForSending(run);
        expect(await request(port, '/close')).toBe(200);
        expect(groupsOf(intake)).toEqual([]);
        expect(await request(port, '/blog/hello')).toBe(500);
        await waitFor(
          () => groupsOf(intake).length > 0,
          RUN_TIMEOUT_MS,
          () => diagnostics(run),
        );
        run.child.stdin.end();
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);
        expect(exit.code, diagnostics(run)).toBe(0);
        const groups = groupsOf(intake);
        expect(groups).toHaveLength(1);
        expect(groups[0]).toMatchObject({
          class: 'RangeError',
          origin: 'handled',
          commit: COMMIT,
          count: 1,
        });
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
