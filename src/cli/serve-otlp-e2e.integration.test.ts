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
import { startIntake, type Intake } from '../../test/intake.js';

// CORE-1128: a real app under the built agent, piped into the built CLI with an OTLP endpoint on
// 127.0.0.1.

const AGENT = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
/** A test value, not a credential: built so no secret scanner reads it as one. */
const AUTH = ['Bearer', 'test-otlp-e2e'].join(' ');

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

describe('pharn-node-diagnostics serve --otlp-endpoint, end to end', () => {
  it('a real app piped into the built CLI reaches the endpoint, with the headers and no query string', async () => {
    const backend = await startIntake();
    intakes.push(backend);
    const base = `${new URL(backend.url).origin}/otlp`;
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
      ['serve', '--port', '0', '--no-passthrough', '--otlp-endpoint', base],
      cliEnv({ OTEL_EXPORTER_OTLP_HEADERS: `authorization=${encodeURIComponent(AUTH)}` }),
    );
    await pipeline(app.child.stdout, cli.child.stdin);
    const exit = await waitForExit(app, RUN_TIMEOUT_MS);
    expect(exit.code, diagnostics(app)).toBe(0);
    await waitForStderr(cli, INPUT_ENDED_LINE, RUN_TIMEOUT_MS);
    const received = (signal: string): boolean =>
      backend.requests.some(({ url }) => url === `/otlp/v1/${signal}`);
    // Before the stop: on Windows a SIGTERM ends the process without running its handlers.
    await waitFor(
      () => received('metrics') && received('traces'),
      RUN_TIMEOUT_MS,
      () => `both signals\n${diagnostics(cli)}`,
    );
    await stopCli(cli);

    for (const { headers, body } of backend.requests) {
      expect(headers['authorization']).toBe(AUTH);
      expect(body).not.toContain('abc123');
    }
    const traces = backend.requests.filter(({ url }) => url === '/otlp/v1/traces');
    expect(traces.map(({ body }) => body).join('\n')).toContain('/users/42');
    expect(cli.stderr()).not.toContain('test-otlp-e2e');
  }, 90_000);
});
