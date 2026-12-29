import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecord } from '../agent/error-record.js';
import { createCollector } from '../collector/index.js';
import { SDK_NAME, SDK_VERSION } from '../shared/sdk.js';
import { makeSample, repoRoot, waitFor } from '../../test/support.js';
import { readSchema, schemaErrors, startIntake, type Intake } from './fixtures/intake.js';
import { createPharnExporter, type PharnExporter, type PharnExporterOptions } from './exporter.js';
import { COUNT_FLUSH_MS, countRequest } from './in-process.js';
import { reportNextError } from './next.js';
import type { PharnPayload, PharnPayloadV2 } from './payload.js';

// CORE-1129: schema version 2 names the client that sent a body (sdk), the body itself (batchId) and
// the app's own Node.js version. Version 1 stays the default and stays as it was.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'version'].join('-');
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const T0 = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
/** Versions no test process runs: Pharn Node Diagnostics needs Node.js 22.18 or later. */
const APP_NODE = '18.19.1';
const NEXT_APP_NODE = '20.11.0';

let intake: Intake;
const exporters: PharnExporter[] = [];
beforeEach(async () => {
  intake = await startIntake();
});
afterEach(async () => {
  await Promise.all(exporters.splice(0).map((link) => link.close()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await intake.close();
});

function exporter(options: Partial<PharnExporterOptions> = {}): PharnExporter {
  const link = createPharnExporter({
    key: KEY,
    url: intake.url,
    intervalMs: 3_600_000,
    backoffMs: 1,
    ...options,
  });
  exporters.push(link);
  return link;
}

function errorLine(timestamp = T0 + 1): ErrorRecord {
  return {
    type: 'error',
    pid: 7,
    timestamp,
    origin: 'uncaught',
    class: 'TypeError',
    message: 'secret message',
    frames: [{ file: '/srv/app/dist/users.js', line: 10, column: 3, function: 'loadUser' }],
  };
}

const header = (fields: Record<string, unknown>) => ({ type: 'header', pid: 7, ...fields });
const sample = (timestamp: number) => ({ ...makeSample(timestamp), pid: 7 });

/** Every body the intake received. */
function bodies<T = PharnPayloadV2>(): T[] {
  return intake.requests.map((request) => JSON.parse(request.body) as T);
}

/** Runs `lines` through a real collector into `link`, one `consume()` run each. */
async function collect(link: PharnExporter, ...runs: unknown[][]): Promise<void> {
  const collector = createCollector({ windowMs: 1000, capacity: 10 });
  collector.subscribe(link.listener);
  for (const lines of runs) await collector.consume(Readable.from(lines));
  await link.flush();
}

describe('both schema versions reach a local server from every sender', () => {
  it.each([1, 2] as const)(
    'version %i: each body fits its schema, and not the other',
    async (n) => {
      await collect(exporter({ schemaVersion: n }), [
        header({ nodeVersion: APP_NODE, commit: COMMIT }),
        sample(T0),
        errorLine(),
      ]);
      vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', KEY);
      vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_URL', intake.url);
      vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION', n === 1 ? undefined : '2');
      vi.stubEnv('VERCEL_ENV', undefined);
      vi.stubEnv('NEXT_PHASE', undefined);
      reportNextError(new RangeError('x'), undefined, undefined, { root: repoRoot });
      await waitFor(() => intake.requests.length === 2, 5000, 'the error');
      countRequest();
      const now = performance.now() + COUNT_FLUSH_MS;
      vi.spyOn(performance, 'now').mockReturnValue(now);
      countRequest();
      await waitFor(() => intake.requests.length === 3, 5000, 'the counts');

      for (const body of bodies<{ schemaVersion: number }>()) {
        expect(body.schemaVersion).toBe(n);
        expect(schemaErrors(body, n)).toEqual([]);
        expect(schemaErrors(body, n === 1 ? 2 : 1)).not.toEqual([]);
      }
      if (n === 2) {
        for (const body of bodies())
          expect(body.sdk).toEqual({ name: SDK_NAME, version: SDK_VERSION });
        expect(bodies().map((body) => body.runtime.version)).toEqual([
          APP_NODE,
          process.versions.node,
          process.versions.node,
        ]);
        expect(new Set(bodies().map((body) => body.batchId)).size).toBe(3);
      }
    },
  );

  it('version 1, the default, is sent as before: the same bytes, whatever the header line says', async () => {
    await collect(exporter(), [
      header({ nodeVersion: APP_NODE, commit: COMMIT }),
      sample(T0),
      errorLine(),
    ]);
    const signature = bodies<PharnPayload>()[0]?.groups[0]?.signature ?? '';
    expect(intake.requests.map((request) => request.body)).toEqual([
      `{"schemaVersion":1,"runtime":{"name":"node","version":"${process.versions.node}"},` +
        `"groups":[{"signature":"${signature}","class":"TypeError","origin":"uncaught",` +
        `"frames":[{"inApp":false,"function":"loadUser"}],"commit":"${COMMIT}",` +
        `"count":1,"firstSeen":${String(T0 + 1)},"lastSeen":${String(T0 + 1)}}]}`,
    ]);
  });

  it('version 2 differs in the body only: same address, same headers', async () => {
    await collect(exporter(), [sample(T0), errorLine()]);
    await collect(exporter({ schemaVersion: 2 }), [sample(T0), errorLine()]);
    const [one, two] = intake.requests.map(({ method, url, headers }) => {
      const rest = { ...headers };
      delete rest['content-length'];
      return { method, url, headers: rest };
    });
    expect(two).toEqual(one);
  });
});

describe('batchId', () => {
  it('a retried request carries the same batchId, and the next request another', async () => {
    let answers = 0;
    intake.respond((res) => {
      answers += 1;
      res.writeHead(answers < 3 ? 503 : 202).end();
    });
    const link = exporter({ schemaVersion: 2 });
    link.listener.error?.(errorLine());
    await link.flush();
    expect(intake.requests).toHaveLength(3);
    expect(new Set(intake.requests.map((request) => request.body)).size).toBe(1);
    const [first] = bodies();
    expect(first?.batchId).toMatch(/^[0-9a-f]{32}$/);

    link.listener.error?.(errorLine());
    await link.flush();
    expect(intake.requests).toHaveLength(4);
    expect(bodies()[3]?.batchId).not.toBe(first?.batchId);
  });
});

describe("the Node.js version sent with version 2 is the app's", () => {
  it('comes from the header line, not from the process that sends', async () => {
    await collect(exporter({ schemaVersion: 2 }), [
      header({ nodeVersion: APP_NODE }),
      sample(T0),
      errorLine(),
    ]);
    expect(process.versions.node).not.toBe(APP_NODE);
    expect(bodies().map((body) => body.runtime)).toEqual([{ name: 'node', version: APP_NODE }]);
  });

  it.each([
    ['no header line', []],
    ["an older agent's header line", [header({ commit: COMMIT })]],
    ["a nightly build's version", [header({ nodeVersion: '25.0.0-nightly20260101' })]],
  ])('is left out, never the sender’s, with %s', async (_name, first) => {
    await collect(exporter({ schemaVersion: 2 }), [...first, sample(T0), errorLine()]);
    expect(bodies().map((body) => body.runtime)).toEqual([{ name: 'node' }]);
    expect(schemaErrors(bodies()[0], 2)).toEqual([]);
  });

  it('is the one of the runtime option when it is given', async () => {
    const runtime = { name: 'node', version: NEXT_APP_NODE } as const;
    await collect(exporter({ schemaVersion: 2, runtime }), [
      header({ nodeVersion: APP_NODE }),
      sample(T0),
      errorLine(),
    ]);
    expect(bodies().map((body) => body.runtime)).toEqual([runtime]);
  });

  it('a header line that names another version ends the request: no body mixes two', async () => {
    const link = exporter({ schemaVersion: 2 });
    await collect(
      link,
      [header({ nodeVersion: APP_NODE }), sample(T0), errorLine()],
      [header({ nodeVersion: APP_NODE }), sample(T0), errorLine()],
      [header({ nodeVersion: NEXT_APP_NODE }), sample(T0), errorLine()],
    );
    expect(bodies().map((body) => [body.runtime.version, body.groups[0]?.count])).toEqual([
      [APP_NODE, 2],
      [NEXT_APP_NODE, 1],
    ]);
    expect([link.sent, link.dropped]).toEqual([3, 0]);
  });
});

describe('the setting', () => {
  it('a bad value stops the exporter from being created', () => {
    for (const bad of [0, 3, Number.NaN]) {
      expect(() => exporter({ schemaVersion: bad as 1 })).toThrow(/schemaVersion must be 1 or 2/);
    }
  });

  it('in the app’s process a bad value is reported, nothing is sent and nothing throws', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const told: string[] = [];
    reportNextError(new Error('x'), undefined, undefined, {
      env: {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
        PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION: 'v2',
      },
      onError: (error) => told.push(error.message),
    });
    expect(told).toEqual(['pharn.dev link: pharn: schemaVersion must be 1 or 2']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('docs/schema/production-errors.v2.json', () => {
  type Node = Record<string, unknown>;
  const properties = (version: 1 | 2) => readSchema(version)['properties'] as Record<string, Node>;

  it("keeps version 1's groups and traffic unchanged", () => {
    expect(readSchema(2)['$defs']).toEqual(readSchema(1)['$defs']);
    expect(properties(2)['groups']).toEqual(properties(1)['groups']);
    expect(properties(2)['traffic']).toEqual(properties(1)['traffic']);
  });
});
