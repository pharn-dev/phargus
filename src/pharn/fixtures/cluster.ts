import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import {
  cliEnv,
  diagnostics,
  repoRoot,
  RUN_TIMEOUT_MS,
  track,
  waitFor,
  waitForExit,
} from '../../../test/support.js';
import type { ErrorRecord } from '../../agent/error-record.js';
import { createCollector, createNdjsonDecoder } from '../../collector/index.js';
import type { PharnExporter } from '../exporter.js';

const AGENT = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
const APP = join(repoRoot, 'src', 'pharn', 'fixtures', 'cluster-app.mjs');

/** Workers 1 and 2 of the cluster app run commit A, 3 and 4 commit B. */
export const COMMIT_A = 'aaaaaaa0123456789abcdef0123456789abcdef0';
export const COMMIT_B = 'bbbbbbb0123456789abcdef0123456789abcdef0';
/** What each commit's two workers serve, and how many of those requests caught an error. */
export const SERVED = { a: 5 + 10, b: 15 + 20 };
export const HANDLED = { a: 1 + 2, b: 3 + 4 };

/**
 * Runs the cluster app with the agent in every process, its shared stdout read by one collector that
 * `exporter` listens to. Tells the primary to crash the workers once every request and handled error
 * has arrived, and resolves, with every error the collector kept, when the app has exited and its
 * output is read.
 */
export async function runCluster(
  exporter: PharnExporter,
  env: Record<string, string> = {},
): Promise<ErrorRecord[]> {
  const errors: ErrorRecord[] = [];
  let requests = 0;
  const collector = createCollector({ windowMs: 1000, capacity: 100 });
  collector.subscribe(exporter.listener);
  collector.subscribe({
    error: (error) => errors.push(error),
    requests: (added) => {
      requests += added.requests;
    },
  });

  const run = track(
    spawn(process.execPath, ['--import', AGENT, APP], {
      cwd: repoRoot,
      env: cliEnv({
        CLUSTER_COMMIT_A: COMMIT_A,
        CLUSTER_COMMIT_B: COMMIT_B,
        PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '100',
        ...env,
      }),
      // No stdin: the workers would inherit it, and on Windows a read pending on it in the primary can
      // keep them from starting.
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      // Node's types have no overload for a fourth entry.
    }) as ChildProcessByStdio<null, Readable, Readable>,
    'never-read',
  );
  const consumed = pipeline(run.child.stdout, createNdjsonDecoder(), (records) =>
    collector.consume(records),
  );
  // Awaited below; until then a failure must not count as an unhandled rejection.
  consumed.catch(() => undefined);
  // More than expected ends the wait too; the caller's exact totals then fail.
  await waitFor(
    () => requests >= SERVED.a + SERVED.b && errors.length >= HANDLED.a + HANDLED.b,
    RUN_TIMEOUT_MS,
    () =>
      `every request and handled error; got ${String(requests)} and ${String(errors.length)}\n` +
      diagnostics(run),
  );
  run.child.send('crash');
  const exit = await waitForExit(run, RUN_TIMEOUT_MS);
  expect(exit.code, diagnostics(run)).toBe(0);
  await consumed;
  return errors;
}
