import { spawnSync } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, cliEnv, repoRoot, tempDir, waitFor } from '../../test/support.js';
import { createCollector, createNdjsonDecoder } from '../collector/index.js';
import type { CollectorListener } from '../collector/index.js';
import { createOtlpMetricsExporter, createOtlpTraceExporter } from '../otel/index.js';
import { schemaErrors, startIntake, type Intake } from '../pharn/fixtures/intake.js';
import { createPharnExporter, reportNextError } from '../pharn/index.js';

// CORE-1132: a real process under the built agent, and the exporters behind it, run with an
// environment, host and pod name in OTEL_RESOURCE_ATTRIBUTES. They are in nothing written or sent.

const SHA = 'fa1eade47b73733d6312d5abfad33ce9e4068081';
const PLATFORM_SHA = 'abcdef1';
const KEY = ['test', 'key', 'otel'].join('-');
const NAME = 'orders-api';
const VERSION = '4.2.0-rc.7';
const OTEL = {
  OTEL_SERVICE_NAME: NAME,
  OTEL_RESOURCE_ATTRIBUTES: [
    `service.version=${VERSION}`,
    `vcs.ref.head.revision=${SHA}`,
    'deployment.environment.name=marker-production-eu',
    'deployment.environment=marker-staging-us',
    'host.name=marker-host',
    'k8s.pod.name=marker-pod',
  ].join(','),
};

// Sends itself requests that report an error until the agent has written one: an error reported
// before the agent has read its config is not recorded.
const APP = `
import { readFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { captureError } from 'pharn-node-diagnostics/agent';
const written = (type) => {
  try {
    return readFileSync(process.env.PHARN_NODE_DIAGNOSTICS_OUTPUT, 'utf8').includes('"type":"' + type + '"');
  } catch { return false; }
};
const server = createServer((req, res) => { captureError(new Error('boom'), req); res.end(); });
server.listen(0, '127.0.0.1', async () => {
  const { port } = server.address();
  for (let i = 0; !written('error') || !written('span'); i += 1) {
    if (i === 400) throw new Error('the agent never wrote an error and a span');
    await new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
        res.resume(); res.on('end', resolve);
      }).on('error', reject);
    });
    await delay(25);
  }
  await delay(200);
  server.close(() => process.exit(0));
});
`;

type Run = { output: string; text: string; stderr: string; lines: Record<string, unknown>[] };

function runApp(env: Record<string, string>): Run {
  const output = join(tempDir('pharn-node-diagnostics-otel-env-'), 'agent.ndjson');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', APP], {
    cwd: repoRoot,
    env: cliEnv({
      ...env,
      PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
      PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50',
    }),
    encoding: 'utf8',
    timeout: 45_000,
  });
  expect(result.status, result.stderr).toBe(0);
  const text = readFileSync(output, 'utf8');
  const lines = text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { output, text, stderr: result.stderr, lines };
}

function expectNoEnvironment(text: string): void {
  for (const part of ['marker-', 'deployment.environment', 'k8s.pod.name']) {
    expect(text).not.toContain(part);
  }
}

const intakes: Intake[] = [];
async function intake(): Promise<Intake> {
  const started = await startIntake();
  intakes.push(started);
  return started;
}

let run: Run;

/** The agent's lines through a collector, as `pharn-node-diagnostics serve` reads them, into `listeners`. */
async function replay(...listeners: CollectorListener[]): Promise<void> {
  const collector = createCollector({ windowMs: 1000, capacity: 100 });
  for (const listener of listeners) collector.subscribe(listener);
  await pipeline(createReadStream(run.output), createNdjsonDecoder(), (records) =>
    collector.consume(records as AsyncIterable<unknown>),
  );
  await collector.close();
}

function stubOtel(): void {
  for (const [name, value] of Object.entries(OTEL)) vi.stubEnv(name, value);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_COMMIT', '');
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', '');
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY', '');
}

beforeAll(() => {
  run = runApp({ ...OTEL, VERCEL_GIT_COMMIT_SHA: PLATFORM_SHA });
}, 60_000);
afterEach(async () => {
  vi.unstubAllEnvs();
  // The mark a key leaves on the process (`src/shared/pharn-key.ts`).
  Reflect.deleteProperty(globalThis, Symbol.for('pharn-node-diagnostics.pharnKey'));
  await Promise.all(intakes.splice(0).map((started) => started.close()));
});
afterAll(cleanup, 60_000);

describe('an environment, host or pod name in OTEL_RESOURCE_ATTRIBUTES', () => {
  it('is in no agent line; the header line names the revision, not the service', () => {
    expect(run.stderr).toBe('');
    expect(run.lines[0]).toMatchObject({ type: 'header', commit: SHA });
    expect(run.lines.map((line) => line['type'])).toEqual(
      expect.arrayContaining(['span', 'error']),
    );
    expectNoEnvironment(run.text);
    expect(run.text).not.toContain(NAME);
    expect(run.text).not.toContain(VERSION);
  });

  it.each(['default', 'metadata'] as const)(
    'is in no OTLP metrics or traces request, %s profile',
    async (profile) => {
      stubOtel();
      const metrics = await intake();
      const traces = await intake();
      const metric = createOtlpMetricsExporter({ url: metrics.url, profile });
      const trace = createOtlpTraceExporter({ url: traces.url, profile });
      await replay(metric.listener, trace.listener);
      await Promise.all([metric.close(), trace.close()]);
      for (const { requests } of [metrics, traces]) {
        expectNoEnvironment(JSON.stringify(requests));
        expect(requests.length).toBeGreaterThan(0);
        for (const request of requests) {
          for (const part of [NAME, VERSION, SHA]) expect(request.body).toContain(part);
        }
      }
    },
  );

  it.each([1, 2] as const)(
    'is in no production-errors request with schema version %i, nor the service name or version',
    async (version) => {
      stubOtel();
      const collected = await intake();
      const link = createPharnExporter({ key: KEY, url: collected.url, schemaVersion: version });
      await replay(link.listener);
      await link.close();

      const inProcess = await intake();
      const failures: Error[] = [];
      vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', KEY);
      vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_URL', inProcess.url);
      vi.stubEnv('VERCEL_ENV', undefined);
      reportNextError(new Error('boom'), undefined, undefined, {
        schemaVersion: version,
        onError: (error) => failures.push(error),
      });
      await waitFor(
        () => inProcess.requests.length > 0 || failures.length > 0,
        10_000,
        'one request',
      );
      expect(failures).toEqual([]);

      for (const { requests } of [collected, inProcess]) {
        expect(requests).toHaveLength(1);
        const body = requests[0]?.body ?? '';
        expect(schemaErrors(JSON.parse(body), version)).toEqual([]);
        expect(body).toContain(SHA);
        const text = JSON.stringify(requests);
        expectNoEnvironment(text);
        expect(text).not.toContain(NAME);
        expect(text).not.toContain(VERSION);
      }
    },
  );
});

describe('an OTEL_RESOURCE_ATTRIBUTES the agent cannot use', () => {
  it('a malformed list leaves the platform commit, with one warning', () => {
    const { lines, stderr } = runApp({
      OTEL_RESOURCE_ATTRIBUTES: `vcs.ref.head.revision=${SHA},marker`,
      VERCEL_GIT_COMMIT_SHA: PLATFORM_SHA,
    });
    expect(lines[0]).toMatchObject({ type: 'header', commit: PLATFORM_SHA });
    expect(lines[0]).not.toHaveProperty('commitIgnored');
    expect(stderr).toMatch(
      /^\[pharn-node-diagnostics\] warning: ignoring OTEL_RESOURCE_ATTRIBUTES: [^\n]+\n$/,
    );
    expect(stderr).not.toContain('marker');
  }, 60_000);

  it('a revision that is not a commit leaves the platform commit, with no warning', () => {
    const { lines, stderr } = runApp({
      OTEL_RESOURCE_ATTRIBUTES: 'vcs.ref.head.revision=marker',
      VERCEL_GIT_COMMIT_SHA: PLATFORM_SHA,
    });
    expect(lines[0]).toMatchObject({ type: 'header', commit: PLATFORM_SHA });
    expect(lines[0]).not.toHaveProperty('commitIgnored');
    expect(stderr).toBe('');
  }, 60_000);

  it('a revision that is not a commit is counted when no platform variable is set, with one warning', () => {
    const { lines, stderr } = runApp({ OTEL_RESOURCE_ATTRIBUTES: 'vcs.ref.head.revision=marker' });
    expect(lines[0]).toMatchObject({ type: 'header', commitIgnored: 1 });
    expect(lines[0]).not.toHaveProperty('commit');
    expect(stderr).toMatch(
      /^\[pharn-node-diagnostics\] warning: ignoring the revision in OTEL_RESOURCE_ATTRIBUTES: [^\n]+\n$/,
    );
    expect(stderr).not.toContain('marker');
  }, 60_000);
});
