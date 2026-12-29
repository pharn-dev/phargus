import { get } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  cliEnv,
  repoRoot,
  RUN_TIMEOUT_MS,
  STARTUP_TIMEOUT_MS,
  waitForStderr,
  type Proc,
} from '../../../test/support.js';
import type { Intake } from '../../pharn/fixtures/intake.js';
import type { PharnPayload, PharnPayloadGroup } from '../../pharn/index.js';

// What the integration tests of `pharn-node-diagnostics/observatory` share: the preload flags, the
// environment, and what reached the intake.

/** Each spawns processes and may wait for one send interval (10 s) on a loaded machine. */
export const TEST_TIMEOUT_MS = 3 * RUN_TIMEOUT_MS;

const dist = (format: string): string => join(repoRoot, 'dist', format, 'observatory', 'auto.js');
export const IMPORT_OBSERVATORY = ['--import', pathToFileURL(dist('esm')).href];
export const REQUIRE_OBSERVATORY = ['--require', dist('cjs')];

export const COMMIT = 'c0ffee0123456789abcdef0123456789abcdef01';
/** A test value, not a credential: built so no secret scanner reads it as one. */
export const KEY = ['test', 'key', 'observatory'].join('-');

export function fixture(name: string): string {
  return fileURLToPath(new URL(name, import.meta.url));
}

/** The environment with the key, the test intake and the commit, and no other PHARN_NODE_DIAGNOSTICS_* variable. */
export function observedEnv(intake: Intake, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return cliEnv({
    PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
    PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
    PHARN_NODE_DIAGNOSTICS_COMMIT: COMMIT,
    ...extra,
  });
}

/** Resolves once the worker thread runs: an error from now on is not a race with its start. */
export async function waitForSending(run: Proc): Promise<void> {
  await waitForStderr(run, /\[pharn-node-diagnostics\] sending error groups/, STARTUP_TIMEOUT_MS);
}

/** The number a fixture printed on stderr after `name`. */
export async function waitForNumber(run: Proc, name: string): Promise<number> {
  const match = await waitForStderr(run, new RegExp(`${name} (\\d+)\\n`), STARTUP_TIMEOUT_MS);
  return Number(match[1]);
}

/** The `[pharn-node-diagnostics]` lines on stderr. */
export function pharnNodeDiagnosticsLines(run: Proc): string[] {
  return run
    .stderr()
    .split('\n')
    .filter((line) => line.startsWith('[pharn-node-diagnostics]'));
}

export function bodiesOf(intake: Intake): PharnPayload[] {
  return intake.requests.map((request) => JSON.parse(request.body) as PharnPayload);
}

export function groupsOf(intake: Intake): PharnPayloadGroup[] {
  return bodiesOf(intake).flatMap((body) => body.groups);
}

/** Requests served, summed over every body the intake received. */
export function trafficOf(intake: Intake): number {
  return bodiesOf(intake)
    .flatMap((body) => body.traffic ?? [])
    .reduce((sum, entry) => sum + entry.requests, 0);
}

/** One GET on its own connection: the status, or 'closed' when the server goes away instead. */
export function request(port: number, path: string): Promise<number | 'closed'> {
  return new Promise((resolve) => {
    get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      res.resume();
      res.on('close', () => resolve(res.statusCode ?? 0));
    }).on('error', () => resolve('closed'));
  });
}
