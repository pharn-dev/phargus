import { createServer, type AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  cliEnv,
  diagnostics,
  RUN_TIMEOUT_MS,
  startNode,
  waitForExit,
} from '../../test/support.js';
import { writeExpressApp } from './fixtures/express-app.js';
import {
  COMMIT,
  phargusLines,
  request,
  TEST_TIMEOUT_MS,
  waitForNumber,
} from './fixtures/observed.js';

afterAll(cleanup, 60_000);

describe('@pharn-dev/phargus/observatory without a key', () => {
  it(
    'opens no connection, writes nothing to stdout, and leaves the app and its exit code alone',
    async () => {
      // Counts connections, not requests: none may be opened.
      let connections = 0;
      const intake = createServer((socket) => {
        connections += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => intake.listen(0, '127.0.0.1', resolve));
      const { port: intakePort } = intake.address() as AddressInfo;
      try {
        // An app that already uses captureError: its import must not start an agent on stdout.
        const app = writeExpressApp('esm', "import '@pharn-dev/phargus/agent';");
        const run = startNode(
          ['--import', '@pharn-dev/phargus/observatory', app.entry],
          cliEnv({
            PHARGUS_PHARN_URL: `http://127.0.0.1:${String(intakePort)}/api/v1/errors`,
            PHARGUS_COMMIT: COMMIT,
          }),
          app.root,
        );
        const port = await waitForNumber(run, 'port');
        expect(await request(port, '/health')).toBe(200);
        expect(await request(port, '/orders/1')).toBe('closed');
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);
        expect(exit.code, diagnostics(run)).toBe(1);
        expect(connections).toBe(0);
        expect(run.stdout()).toBe('');
        expect(phargusLines(run)).toEqual([
          '[phargus] PHARGUS_PHARN_KEY is not set: the observatory is off and nothing is sent',
        ]);
      } finally {
        await new Promise<void>((resolve) => intake.close(() => resolve()));
      }
    },
    TEST_TIMEOUT_MS,
  );
});
