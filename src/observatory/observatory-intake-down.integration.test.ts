import type { ServerResponse } from 'node:http';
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
  IMPORT_OBSERVATORY,
  observedEnv,
  pharnNodeDiagnosticsLines,
  request,
  TEST_TIMEOUT_MS,
  waitForNumber,
  waitForSending,
} from './fixtures/observed.js';

/** The 2 s the exit may wait, plus room for a loaded machine. All four attempts take over 25 s. */
const EXIT_LIMIT_MS = 2000 + 8000;

afterAll(cleanup, 60_000);

describe('with an intake that is down', () => {
  it.each([
    ['never answers', (): void => undefined],
    ['answers 500', (res: ServerResponse): void => void res.writeHead(500).end()],
  ])(
    '%s: the app answers every request, and its crash is delayed by a bounded time',
    async (_name, respond) => {
      const intake = await startIntake();
      intake.respond(respond);
      try {
        const run = startNode(
          [...IMPORT_OBSERVATORY, fixture('http-app.mjs')],
          observedEnv(intake),
        );
        const port = await waitForNumber(run, 'port');
        await waitForSending(run);
        const answers = await Promise.all(
          Array.from({ length: 50 }, (_, index) => request(port, `/items/${String(index)}`)),
        );
        expect(answers).toEqual(answers.map(() => 200));
        const crashedAt = performance.now();
        expect(await request(port, '/crash')).toBe('closed');
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);
        expect(performance.now() - crashedAt).toBeLessThan(EXIT_LIMIT_MS);
        expect(exit.code, diagnostics(run)).toBe(1);
        expect(intake.requests.length).toBeGreaterThan(0);
        expect(run.stdout()).toBe('');
        expect(pharnNodeDiagnosticsLines(run).slice(1)).toEqual([
          '[pharn-node-diagnostics] not every error and request count of the last seconds could be sent',
        ]);
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
