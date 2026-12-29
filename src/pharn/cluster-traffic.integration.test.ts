import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, RUN_TIMEOUT_MS } from '../../test/support.js';
import { COMMIT_A, COMMIT_B, HANDLED, runCluster, SERVED } from './fixtures/cluster.js';
import { schemaErrors, startIntake, type Intake } from './fixtures/intake.js';
import { createPharnExporter } from './exporter.js';
import type { PharnPayload } from './payload.js';

// CORE-1127: errors per request is right for a cluster only when both counts come from the same
// processes: every worker's, whatever process the windows follow.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'cluster', 'traffic'].join('-');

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

describe('the request counts of a cluster', () => {
  it.each([
    ['with tracing on', {}],
    ['with tracing off', { PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER: '0' }],
  ])(
    'AC4: traffic and handled errors both count all 4 workers, %s',
    async (_case, env) => {
      const exporter = createPharnExporter({ key: KEY, url: intake.url, intervalMs: 3_600_000 });
      await runCluster(exporter, env);
      await exporter.flush();
      await exporter.close();

      expect(intake.requests).toHaveLength(1);
      const body = JSON.parse(intake.requests[0]?.body ?? '') as PharnPayload;
      expect(schemaErrors(body)).toEqual([]);
      const byCommit = <T extends { commit?: string }>(items: readonly T[] = []): T[] =>
        [...items].sort((a, b) => String(a.commit).localeCompare(String(b.commit)));
      expect(byCommit(body.traffic)).toEqual([
        { commit: COMMIT_A, requests: SERVED.a, dropped: 0 },
        { commit: COMMIT_B, requests: SERVED.b, dropped: 0 },
      ]);
      const handled = body.groups.filter((group) => group.origin === 'handled');
      expect(byCommit(handled).map(({ commit, count }) => [commit, count])).toEqual([
        [COMMIT_A, HANDLED.a],
        [COMMIT_B, HANDLED.b],
      ]);
    },
    4 * RUN_TIMEOUT_MS,
  );
});
