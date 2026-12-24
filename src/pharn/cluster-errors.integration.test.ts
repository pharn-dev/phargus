import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, RUN_TIMEOUT_MS } from '../../test/support.js';
import { COMMIT_A, COMMIT_B, HANDLED, runCluster } from './fixtures/cluster.js';
import { schemaErrors, startIntake, type Intake } from './fixtures/intake.js';
import { createPharnExporter } from './exporter.js';
import type { PharnPayload } from './payload.js';

// CORE-1127: a node:cluster app piped to one collector. Its windows follow one process; the errors of
// every worker are still grouped and sent, each on its own worker's commit.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'cluster'].join('-');

let intake: Intake;
beforeEach(async () => {
  vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
  intake = await startIntake();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await intake.close();
});
afterAll(cleanup, 60_000);

describe('the errors of a cluster', () => {
  it(
    'AC1: errors of all 4 workers, handled and uncaught, are grouped by commit and sent',
    async () => {
      const exporter = createPharnExporter({ key: KEY, url: intake.url, intervalMs: 3_600_000 });
      const errors = await runCluster(exporter);
      await exporter.flush();
      await exporter.close();

      const uncaught = errors.filter((error) => error.origin === 'uncaught');
      expect(new Set(uncaught.map((error) => error.pid)).size).toBe(4);
      expect(new Set(errors.map((error) => error.pid)).size).toBe(4);

      expect(intake.requests).toHaveLength(1);
      const body = JSON.parse(intake.requests[0]?.body ?? '') as PharnPayload;
      expect(schemaErrors(body)).toEqual([]);
      const groups = body.groups.map(
        (group) => `${String(group.commit)} ${group.origin} ${group.class} ${String(group.count)}`,
      );
      expect(groups.sort()).toEqual([
        `${COMMIT_A} handled TypeError ${String(HANDLED.a)}`,
        `${COMMIT_A} uncaught RangeError 2`,
        `${COMMIT_B} handled TypeError ${String(HANDLED.b)}`,
        `${COMMIT_B} uncaught RangeError 2`,
      ]);
      expect(exporter.sent).toBe(errors.length);
    },
    4 * RUN_TIMEOUT_MS,
  );
});
