import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  cleanup,
  cliEnv,
  diagnostics,
  INPUT_ENDED_LINE,
  repoRoot,
  RUN_TIMEOUT_MS,
  startCli,
  stopCli,
  tempDir,
  track,
  waitFor,
  waitForExit,
  waitForStderr,
} from '../../test/support.js';
import { startIntake, type Intake } from '../pharn/fixtures/intake.js';

// CORE-1128: a real app under the built agent, piped into the built CLI with the observatory opt-in
// and a key. Both intakes are on 127.0.0.1.

const AGENT = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'otlp', 'e2e'].join('-');

const APP = `
import { createServer } from 'node:http';
const server = createServer((req, res) => res.end('ok'));
server.listen(0, '127.0.0.1', async () => {
  const base = 'http://127.0.0.1:' + server.address().port;
  await (await fetch(base + '/users/42?token=abc123')).text();
  // Long enough for a sample after the request (PHARN_NODE_DIAGNOSTICS_INTERVAL_MS is 50).
  setTimeout(() => {
    server.close();
    server.closeAllConnections();
  }, 300);
});
`;

afterAll(cleanup, 60_000);
const intakes: Intake[] = [];
afterEach(async () => {
  await Promise.all(intakes.splice(0).map((intake) => intake.close()));
});

describe('pharn-node-diagnostics serve --otlp-observatory, end to end', () => {
  it('AC-1/AC-4: a real app piped into the built CLI reaches the intake with no request path', async () => {
    const [errors, observatory] = [await startIntake(), await startIntake()];
    intakes.push(errors, observatory);
    const appPath = join(tempDir('pharn-node-diagnostics-otlp-e2e-'), 'app.mjs');
    writeFileSync(appPath, APP);

    const app = track(
      spawn(process.execPath, ['--import', AGENT, appPath], {
        env: cliEnv({ PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
      'never-read',
    );
    const cli = startCli(
      ['serve', '--port', '0', '--no-passthrough', '--otlp-observatory'],
      cliEnv({
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
        PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL: `${new URL(observatory.url).origin}/api/v1/otlp`,
      }),
    );
    await pipeline(app.child.stdout, cli.child.stdin);
    const exit = await waitForExit(app, RUN_TIMEOUT_MS);
    expect(exit.code, diagnostics(app)).toBe(0);
    await waitForStderr(cli, INPUT_ENDED_LINE, RUN_TIMEOUT_MS);
    const received = (signal: string): boolean =>
      observatory.requests.some(({ url }) => url === `/api/v1/otlp/v1/${signal}`);
    // Before the stop: on Windows a SIGTERM ends the process without running its handlers.
    await waitFor(
      () => received('metrics') && received('traces'),
      RUN_TIMEOUT_MS,
      () => `both signals\n${diagnostics(cli)}`,
    );
    await stopCli(cli);

    for (const { headers, body } of observatory.requests) {
      expect(headers['authorization']).toBe(`Bearer ${KEY}`);
      expect(body).not.toContain('/users/42');
      expect(body).not.toContain('abc123');
    }
    expect(cli.stderr()).not.toContain(KEY);
  }, 90_000);
});
