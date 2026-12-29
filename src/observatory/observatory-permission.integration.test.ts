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
  fixture,
  groupsOf,
  observedEnv,
  pharnNodeDiagnosticsLines,
  request,
  REQUIRE_OBSERVATORY,
  TEST_TIMEOUT_MS,
  waitForNumber,
  waitForSending,
} from './fixtures/observed.js';

const PERMISSION = [
  '--permission',
  '--allow-fs-read=*',
  // Node releases whose permission model covers the network have this flag, and need it here.
  ...(process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net'] : []),
];

afterAll(cleanup, 60_000);

describe('under the Node permission model', () => {
  it(
    'with --allow-worker, an error is sent',
    async () => {
      const intake = await startIntake();
      try {
        const run = startNode(
          [
            ...PERMISSION,
            '--allow-worker',
            ...REQUIRE_OBSERVATORY,
            fixture('exit-app.cjs'),
            'rejection',
          ],
          observedEnv(intake),
        );
        await waitForSending(run);
        run.child.stdin.end();
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);
        expect(exit.code, diagnostics(run)).toBe(1);
        expect(groupsOf(intake)).toMatchObject([{ class: 'RangeError', origin: 'rejection' }]);
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'without it, one line on stderr says so and the app runs',
    async () => {
      const intake = await startIntake();
      try {
        const run = startNode(
          [...PERMISSION, ...REQUIRE_OBSERVATORY, fixture('http-app.mjs')],
          observedEnv(intake),
        );
        const port = await waitForNumber(run, 'port');
        expect(await request(port, '/')).toBe(200);
        expect(await request(port, '/crash')).toBe('closed');
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);
        expect(exit.code, diagnostics(run)).toBe(1);
        expect(intake.requests).toEqual([]);
        expect(pharnNodeDiagnosticsLines(run)).toHaveLength(1);
        expect(pharnNodeDiagnosticsLines(run)[0]).toMatch(
          /^\[pharn-node-diagnostics\] agent disabled: .*--allow-worker/,
        );
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
