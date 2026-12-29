import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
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
  startCli,
  stopCli,
  tempDir,
  track,
  waitForExit,
  waitForStderr,
  RUN_TIMEOUT_MS,
  sleep,
  waitFor,
} from '../../test/support.js';
import { schemaErrors, startIntake, type Intake } from '../pharn/fixtures/intake.js';
import type { PharnPayload } from '../pharn/index.js';

// CORE-524, epic CORE-488 "done when": an application with a seeded bug, run with the built agent
// (PHARN_NODE_DIAGNOSTICS_COMMIT set) and piped into the built `pharn-node-diagnostics serve --repo-root` with a key pointing at a
// loopback intake, makes one error group appear there with its class, frames (source file and line)
// and commit. With no key, the same run makes no request to the intake.

const AGENT = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
const COMMIT = 'C0FFEE0123456789ABCDEF0123456789ABCDEF01';
/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'e2e'].join('-');

afterAll(cleanup, 60_000);
const intakes: Intake[] = [];
afterEach(async () => {
  await Promise.all(intakes.splice(0).map((intake) => intake.close()));
});

/**
 * A checkout whose dist/app.js throws from handleRequest on line 2, with a source map that maps
 * that line to src/app.ts line 8. The error's message holds a request path and a local variable.
 */
function writeApp(): string {
  const root = realpathSync(tempDir('pharn-node-diagnostics-pharn-e2e-'));
  mkdirSync(join(root, 'dist'));
  writeFileSync(
    join(root, 'dist', 'app.js'),
    [
      "'use strict';",
      "function handleRequest(requestPath) { const sessionSecret = 'hunter2-session-secret'; throw new Error('cannot load ' + requestPath + ' with ' + sessionSecret); }",
      "setTimeout(() => handleRequest('/users/42?token=abc123'), 100);",
      '//# sourceMappingURL=app.js.map',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'dist', 'app.js.map'),
    JSON.stringify({ version: 3, sources: ['../src/app.ts'], names: [], mappings: 'AAAA;AAOA' }),
  );
  return root;
}

/** The exporter's interval under `pharn-node-diagnostics serve`, plus room for a loaded CI machine. */
const INTERVAL_WAIT_MS = 10_000 + 15_000;

/**
 * Runs the app with the built agent, piped into the built CLI, waits for `settled` after the input
 * ends, then stops the CLI. The request is awaited from the exporter's interval, not from the
 * shutdown flush: on Windows a SIGTERM ends the process without running its handlers.
 */
async function runPiped(
  root: string,
  serveEnv: Record<string, string>,
  settled: () => Promise<void>,
): Promise<string> {
  const app = track(
    spawn(process.execPath, ['--import', AGENT, join(root, 'dist', 'app.js')], {
      cwd: root,
      env: cliEnv({
        PHARN_NODE_DIAGNOSTICS_COMMIT: COMMIT,
        PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES: '1',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
    'never-read',
  );
  const cli = startCli(
    ['serve', '--port', '0', '--no-passthrough', '--repo-root', root],
    cliEnv(serveEnv),
  );
  await pipeline(app.child.stdout, cli.child.stdin);
  const exit = await waitForExit(app, RUN_TIMEOUT_MS);
  expect(exit.code, diagnostics(app)).toBe(1);
  await waitForStderr(cli, INPUT_ENDED_LINE, RUN_TIMEOUT_MS);
  await settled();
  await stopCli(cli);
  return cli.stderr();
}

describe('a seeded bug reaches the pharn.dev intake as one error group', () => {
  it('with a key: one group with class, source frames and commit, and nothing private', async () => {
    const intake = await startIntake();
    // CORE-1136: the app writes its message, and an address for messages without the switch gets none.
    const content = await startIntake();
    intakes.push(intake, content);
    const root = writeApp();
    const stderr = await runPiped(
      root,
      {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
        PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: content.url,
      },
      () => waitFor(() => intake.requests.length > 0, INTERVAL_WAIT_MS, 'the interval request'),
    );
    expect(intake.requests, stderr).toHaveLength(1);
    expect(content.requests).toHaveLength(0);
    const raw = intake.requests[0]?.body ?? '';
    const body = JSON.parse(raw) as PharnPayload;
    expect(schemaErrors(body)).toEqual([]);
    expect(body.groups).toHaveLength(1);
    const [group] = body.groups;
    expect(group).toMatchObject({
      class: 'Error',
      origin: 'uncaught',
      commit: COMMIT.toLowerCase(),
      count: 1,
    });
    expect(group?.frames[0]).toMatchObject({
      inApp: true,
      path: 'src/app.ts',
      line: 8,
      function: 'handleRequest',
    });
    for (const secret of ['cannot load', '/users/42', 'token=abc123', 'hunter2', root]) {
      expect(raw).not.toContain(secret);
    }
    expect(stderr).toMatch(/ pharn\.dropped=0\n/);
    expect(stderr).not.toContain(KEY);
  }, 90_000);

  it('with no key: the same run makes no request to the intake', async () => {
    const intake = await startIntake();
    intakes.push(intake);
    // Past one whole interval: a link that existed would have sent by then.
    const stderr = await runPiped(
      writeApp(),
      { PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url },
      () => sleep(11_000),
    );
    expect(intake.requests).toHaveLength(0);
    // Any mention of the link; the project name alone is no such mention.
    expect(stderr).not.toMatch(/pharn(?!-node-diagnostics)/);
  }, 90_000);
});
