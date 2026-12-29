import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  diagnostics,
  RUN_TIMEOUT_MS,
  startNode,
  STARTUP_TIMEOUT_MS,
  tempDir,
  waitForExit,
  waitForStderr,
} from '../../test/support.js';
import { startIntake } from '../pharn/fixtures/intake.js';
import {
  fixture,
  IMPORT_OBSERVATORY,
  observedEnv,
  pharnNodeDiagnosticsLines,
  TEST_TIMEOUT_MS,
  waitForSending,
} from './fixtures/observed.js';

afterAll(cleanup, 60_000);

describe('threads', () => {
  it(
    "starts once, on the main thread, though the app's own worker threads run the preload too",
    async () => {
      const intake = await startIntake();
      try {
        const run = startNode(
          [...IMPORT_OBSERVATORY, fixture('threads-app.mjs')],
          observedEnv(intake),
        );
        await waitForSending(run);
        const [, started] = await waitForStderr(run, /started (\{.*\})\n/, STARTUP_TIMEOUT_MS);
        run.child.stdin.end();
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);
        expect(exit.code, diagnostics(run)).toBe(0);
        expect(JSON.parse(started ?? '')).toEqual({
          main: ['pharn-node-diagnostics.observatory', 'pharn-node-diagnostics.agent'],
          threads: [[], []],
        });
        expect(pharnNodeDiagnosticsLines(run)).toHaveLength(1);
        expect(run.stdout()).toBe('');
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps the app's preloads, flags and NODE_OPTIONS, out of the observatory's own thread",
    async () => {
      const intake = await startIntake();
      const dir = tempDir('pharn-node-diagnostics-observatory-preload-');
      const preload = (name: string): string => {
        const file = join(dir, `${name}.cjs`);
        writeFileSync(file, `require('node:fs').writeSync(2, 'preload ${name}\\n');`);
        return file;
      };
      try {
        const run = startNode(
          [...IMPORT_OBSERVATORY, '--require', preload('flag'), fixture('exit-app.cjs'), 'handled'],
          observedEnv(intake, {
            // A path in NODE_OPTIONS is quoted, and its backslashes are escapes.
            NODE_OPTIONS: `--require "${preload('option').replaceAll('\\', '/')}"`,
          }),
        );
        await waitForSending(run);
        run.child.stdin.end();
        const exit = await waitForExit(run, RUN_TIMEOUT_MS);
        expect(exit.code, diagnostics(run)).toBe(0);
        expect(
          run
            .stderr()
            .match(/preload \w+/g)
            ?.sort(),
        ).toEqual(['preload flag', 'preload option']);
      } finally {
        await intake.close();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
