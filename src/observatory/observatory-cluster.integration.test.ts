import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  diagnostics,
  RUN_TIMEOUT_MS,
  startNode,
  waitFor,
  waitForExit,
  writeStdin,
} from '../../test/support.js';
import { startIntake } from '../pharn/fixtures/intake.js';
import {
  fixture,
  groupsOf,
  IMPORT_OBSERVATORY,
  observedEnv,
  pharnNodeDiagnosticsLines,
  request,
  TEST_TIMEOUT_MS,
  trafficOf,
  waitForNumber,
} from './fixtures/observed.js';

afterAll(cleanup, 60_000);

describe('a clustered app', () => {
  it(
    'each process counts its own requests and sends its own errors, once',
    async () => {
      const intake = await startIntake();
      try {
        const run = startNode(
          [...IMPORT_OBSERVATORY, fixture('cluster-app.mjs')],
          observedEnv(intake),
        );
        const first = await waitForNumber(run, 'first');
        const second = await waitForNumber(run, 'second');
        // Only the primary reads stdin: on Windows a worker that shares it may never start.
        for (const name of ['first', 'second']) {
          expect(run.stderr()).toContain(`${name} stdin ignored: true`);
        }
        const sending = (): string[] =>
          pharnNodeDiagnosticsLines(run).filter((line) => line.includes('sending error groups'));
        await waitFor(
          () => sending().length === 3,
          RUN_TIMEOUT_MS,
          () => diagnostics(run),
        );
        const paths = ['/capture', '/', '/', '/', '/'];
        for (const path of paths) expect(await request(first, path)).toBe(200);
        for (let index = 0; index < 10; index += 1) expect(await request(second, '/')).toBe(200);
        // Each process sends its counts at its next interval.
        await waitFor(
          () => trafficOf(intake) >= 15,
          RUN_TIMEOUT_MS,
          () => diagnostics(run),
        );
        await writeStdin(run, 'crash\n');
        await waitFor(
          () => groupsOf(intake).some((group) => group.origin === 'uncaught'),
          RUN_TIMEOUT_MS,
          () => diagnostics(run),
        );
        run.child.stdin.end();
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);

        expect(exit.code, diagnostics(run)).toBe(0);
        expect(run.stdout()).toBe('');
        expect(sending()).toHaveLength(3);
        expect(trafficOf(intake)).toBe(15);
        const seen = groupsOf(intake).map(({ class: name, origin, count }) => [
          name,
          origin,
          count,
        ]);
        expect(seen.sort()).toEqual([
          ['RangeError', 'uncaught', 1],
          ['TypeError', 'handled', 1],
        ]);
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
