import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { cleanup, repoRoot } from '../../test/support.js';
import type { ErrorRecord } from '../agent/error-record.js';
import { schemaErrors, startIntake } from '../pharn/fixtures/intake.js';
import type { PharnPayload } from '../pharn/index.js';
import { openWorkerOutput } from './worker-output.js';

const WAIT = { timeout: 30_000, interval: 10 };

afterAll(cleanup, 60_000);

const ERROR: ErrorRecord = {
  type: 'error',
  pid: process.pid,
  timestamp: Date.now(),
  class: 'RangeError',
  origin: 'uncaught',
  frames: [{ function: 'load', file: join(repoRoot, 'server.js'), line: 3, column: 1 }],
};

describe('openWorkerOutput with a real worker thread', () => {
  it.each(['esm', 'cjs'])(
    'sends through the built %s worker and ends it',
    async (format) => {
      const intake = await startIntake();
      try {
        const reports: string[] = [];
        const output = openWorkerOutput(
          { key: 'test-key', url: intake.url, schemaVersion: 2, repoRoot, commit: 'abcdef1' },
          (message) => reports.push(message),
          join(repoRoot, 'dist', format, 'observatory', 'workers', 'observatory.worker.js'),
        );
        output.onUncaughtError(ERROR);
        output.destination.end();
        await vi.waitFor(() => expect(output.destination.writableFinished).toBe(true), WAIT);
        expect(reports).toEqual([]);
        expect(intake.requests).toHaveLength(1);
        const body = JSON.parse(intake.requests[0]?.body ?? '') as PharnPayload;
        expect(body.groups).toMatchObject([{ class: 'RangeError', commit: 'abcdef1', count: 1 }]);
        expect(schemaErrors(body, 2)).toEqual([]);
      } finally {
        await intake.close();
      }
    },
    60_000,
  );

  it('a worker file that is missing destroys the output, and does not throw into the app', async () => {
    const output = openWorkerOutput(
      { key: 'test-key', schemaVersion: 1, repoRoot },
      () => undefined,
      join(repoRoot, 'dist', 'missing.worker.js'),
    );
    await vi.waitFor(() => expect(output.destination.errored).toBeTruthy(), WAIT);
    expect(output.destination.errored?.message).toMatch(
      /^the observatory's worker thread failed: Cannot find module/,
    );
  }, 60_000);
});
