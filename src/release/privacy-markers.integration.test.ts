import { spawnSync } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, cliEnv, repoRoot, tempDir, waitFor } from '../../test/support.js';
import { createCollector, createNdjsonDecoder } from '../collector/index.js';
import type { CollectorListener } from '../collector/index.js';
import {
  createOtlpMetricsExporter,
  createOtlpTraceExporter,
  type OtlpMetricsRequest,
  type OtlpTracesRequest,
} from '../otel/index.js';
import { schemaErrors, startIntake, type Intake } from '../pharn/fixtures/intake.js';
import {
  createPharnContentExporter,
  createPharnExporter,
  reportNextError,
  type PharnPayload,
  type PharnPayloadV2,
} from '../pharn/index.js';
import { SDK_NAME, SDK_VERSION } from '../shared/sdk.js';

// CORE-1130: values planted in requests and errors of a real Express app under the built agent never
// appear in a body the OTLP exporters (metadata profile) or the pharn.dev link send.

// Built at run time, so no secret scanner reads them as credentials.
const TOKEN = ['ghp', 'aB3d'.repeat(9)].join('_');
const HEX = '9f86d081'.repeat(5);
const EMAIL = 'alice.marker@example.com';
const PATH = '/srv/marker/customers.db';
const PASSWORD = 'hunter2-marker';
const MARKERS = { TOKEN, HEX, EMAIL, PATH, PASSWORD };
const KEY = ['test', 'key', 'markers'].join('-');

type PharnModule = typeof import('../pharn/index.js');

const APP = `
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import '@pharn-dev/phargus/agent';
import { errorMiddleware, requestMiddleware } from '@pharn-dev/phargus/express';
const { TOKEN, HEX, EMAIL, PATH, PASSWORD } = JSON.parse(process.env.MARKERS);
const text = [TOKEN, HEX, EMAIL, PATH, PASSWORD].join(' ');
const inClass = (name) => () => { throw new ({ [name]: class extends Error {} }[name])(text); };
const withCode = (code) => () => { throw Object.assign(new Error(text), { code }); };
const inFunction = (name) => ({ [name]: () => { throw new Error(text); } })[name];
const failures = [
  inClass(TOKEN), inClass(EMAIL), inClass(PATH),
  withCode(TOKEN), withCode(HEX),
  inFunction(TOKEN), inFunction(EMAIL), inFunction(PATH),
];
const lines = (type) => {
  try {
    return readFileSync(process.env.PHARGUS_OUTPUT, 'utf8').split('"type":"' + type + '"').length - 1;
  } catch { return 0; }
};
const app = express();
app.set('env', 'test');
app.use(requestMiddleware);
app.post('/reset/:value/:failure', (req) => { failures[Number(req.params.failure)](); });
// A route declared with a secret in it.
app.post('/hook/' + TOKEN, (_req, res) => { res.end(); });
app.use(errorMiddleware);
const server = app.listen(0, '127.0.0.1', async () => {
  const send = (path) => new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port: server.address().port, method: 'POST', agent: false, path,
      headers: { authorization: 'Bearer ' + TOKEN, cookie: 'session=' + PASSWORD, 'x-user': EMAIL },
    }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(text);
  });
  const query = '?email=' + EMAIL + '&password=' + PASSWORD + '&file=' + PATH;
  for (const [i] of failures.entries()) await send('/reset/' + TOKEN + '/' + i + query);
  // No route matches: the span has no template.
  await send('/files' + PATH + '/' + HEX + '/' + EMAIL + query);
  await send('/hook/' + TOKEN);
  for (let i = 0; lines('span') < failures.length + 2 || lines('error') < failures.length; i += 1) {
    if (i === 400) throw new Error('the agent never wrote every line');
    await delay(25);
  }
  await delay(200);
  server.close(() => process.exit(0));
});
`;

const REQUESTS = 10;
const CLASS_ERRORS = 3;
const OTHER_ERRORS = 5;

const output = join(tempDir('phargus-markers-'), 'agent.ndjson');
const intakes: Intake[] = [];

async function intake(): Promise<Intake> {
  const started = await startIntake();
  intakes.push(started);
  return started;
}

/** The agent's lines through the collector, as `phargus serve` reads them, into `listeners`. */
async function replay(...listeners: CollectorListener[]): Promise<void> {
  const collector = createCollector({ windowMs: 1000, capacity: 100 });
  for (const listener of listeners) collector.subscribe(listener);
  await pipeline(createReadStream(output), createNdjsonDecoder(), (records) =>
    collector.consume(records as AsyncIterable<unknown>),
  );
  await collector.close();
}

function bodies(from: Intake): string {
  return from.requests.map((request) => request.body).join('\n');
}

function expectNoMarkers(text: string): void {
  for (const [name, marker] of Object.entries(MARKERS)) {
    expect(text.includes(marker), `${name} was sent`).toBe(false);
  }
  // Pieces of the markers and of the planted requests.
  for (const piece of [
    'example.com',
    '/reset/ghp',
    '/hook',
    '/files',
    'customers',
    'hunter2',
    'password',
  ]) {
    expect(text, `${piece} was sent`).not.toContain(piece);
  }
}

/** The body fits its schema, and what only version 2 has holds nothing else of the app (CORE-1129). */
function expectBodyOf(version: 1 | 2, body: PharnPayload | PharnPayloadV2): void {
  expect(schemaErrors(body, version)).toEqual([]);
  if (version === 1) return;
  const { batchId, sdk, runtime } = body as PharnPayloadV2;
  expect(batchId).toMatch(/^[0-9a-f]{32}$/);
  expect(sdk).toEqual({ name: SDK_NAME, version: SDK_VERSION });
  // The app of these tests runs this process's Node.js.
  expect(runtime).toEqual({ name: 'node', version: process.versions.node });
}

beforeAll(() => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', APP], {
    cwd: repoRoot,
    env: cliEnv({
      MARKERS: JSON.stringify(MARKERS),
      PHARGUS_OUTPUT: output,
      PHARGUS_INTERVAL_MS: '50',
      PHARGUS_ERROR_MESSAGES: '1',
    }),
    encoding: 'utf8',
    timeout: 45_000,
  });
  expect(result.status, result.stderr).toBe(0);
}, 60_000);
afterEach(async () => {
  vi.unstubAllEnvs();
  // The mark a key leaves on the process (`src/shared/pharn-key.ts`).
  Reflect.deleteProperty(globalThis, Symbol.for('phargus.pharnKey'));
  // What the in-process reporter keeps, its one report per failure streak too (`src/pharn/in-process.ts`).
  Reflect.deleteProperty(globalThis, Symbol.for('phargus.pharn.inProcess'));
  await Promise.all(intakes.splice(0).map((started) => started.close()));
});
afterAll(cleanup, 60_000);

describe('planted secrets, emails, tokens and paths', () => {
  it('are in what the agent writes: path, route, message, class, code and function name', () => {
    const lines = readFileSync(output, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const errors = lines.filter((line) => line['type'] === 'error');
    const spans = lines.filter((line) => line['type'] === 'span');
    expect(spans).toHaveLength(REQUESTS);
    expect(spans.map((span) => span['route'])).toContain(`/hook/${TOKEN}`);
    expect(errors).toHaveLength(CLASS_ERRORS + OTHER_ERRORS);
    expect(errors.map((e) => e['class'])).toEqual(expect.arrayContaining([TOKEN, EMAIL, PATH]));
    expect(errors.map((e) => e['code'])).toEqual(expect.arrayContaining([TOKEN, HEX]));
    const functions = JSON.stringify(errors.map((e) => e['frames']));
    for (const marker of [TOKEN, EMAIL, PATH]) expect(functions).toContain(marker);
    expect(String(errors[0]?.['message'])).toContain(PASSWORD);
  });

  it('reach a backend on the default profile, so the checks below can fail', async () => {
    vi.stubEnv('PHARGUS_PHARN_KEY', '');
    vi.stubEnv('PHARGUS_PHARN_PREVIEW_KEY', '');
    const traces = await intake();
    const metrics = await intake();
    const trace = createOtlpTraceExporter({ url: traces.url });
    const metric = createOtlpMetricsExporter({ url: metrics.url });
    await replay(trace.listener, metric.listener);
    await Promise.all([trace.close(), metric.close()]);
    expect(bodies(traces)).toContain(TOKEN);
    expect(bodies(traces)).toContain(PATH);
    expect(bodies(metrics)).toContain('host.name');
  });

  it('are in no OTLP body when a pharn.dev key is set, and no other attribute appears', async () => {
    vi.stubEnv('PHARGUS_PHARN_KEY', KEY);
    const traces = await intake();
    const metrics = await intake();
    const trace = createOtlpTraceExporter({ url: traces.url });
    const serviceInstanceId = `${hostname()}-${String(process.pid)}`;
    const metric = createOtlpMetricsExporter({ url: metrics.url, serviceInstanceId });
    await replay(trace.listener, metric.listener);
    await Promise.all([trace.close(), metric.close()]);

    expectNoMarkers(bodies(traces));
    expect(trace.exportedItems).toBe(REQUESTS);
    const sent = traces.requests.flatMap(
      (request) => (JSON.parse(request.body) as OtlpTracesRequest).resourceSpans,
    );
    const spans = sent.flatMap((resource) => resource.scopeSpans[0].spans);
    expect(new Set(spans.map((span) => span.name))).toEqual(
      new Set(['POST /reset/:value/:failure', 'POST']),
    );
    expect(new Set(spans.flatMap((span) => span.attributes.map(({ key }) => key)))).toEqual(
      new Set(['http.request.method', 'http.route', 'http.response.status_code']),
    );
    expect(sent.flatMap((r) => r.resource.attributes.map(({ key }) => key))).toEqual(
      sent.map(() => 'service.name'),
    );

    expectNoMarkers(bodies(metrics));
    expect(bodies(metrics)).not.toContain(hostname());
    expect(metric.exportedItems).toBeGreaterThan(0);
    for (const request of metrics.requests) {
      const [resource] = (JSON.parse(request.body) as OtlpMetricsRequest).resourceMetrics;
      expect(resource.resource.attributes.map(({ key }) => key)).toEqual([
        'service.name',
        'service.instance.id',
      ]);
    }
  });

  it('are in no OTLP body when only the CommonJS copy of the package was given a key', async () => {
    vi.stubEnv('PHARGUS_PHARN_KEY', '');
    vi.stubEnv('PHARGUS_PHARN_PREVIEW_KEY', '');
    const traces = await intake();
    const trace = createOtlpTraceExporter({ url: traces.url });
    const built = createRequire(import.meta.url)('@pharn-dev/phargus/pharn') as PharnModule;
    built.createPharnSender({ key: KEY });
    await replay(trace.listener);
    await trace.close();
    expect(trace.exportedItems).toBe(REQUESTS);
    expectNoMarkers(bodies(traces));
  });

  it.each([1, 2] as const)(
    'are in no body of the pharn.dev link with schema version %i, which still sends what it can',
    async (version) => {
      const errors = await intake();
      const link = createPharnExporter({ key: KEY, url: errors.url, schemaVersion: version });
      await replay(link.listener);
      await link.close();
      expect(errors.requests).toHaveLength(1);
      expectNoMarkers(bodies(errors));
      const payload = JSON.parse(bodies(errors)) as PharnPayload;
      expectBodyOf(version, payload);
      expect(payload.traffic).toEqual([{ requests: REQUESTS, dropped: 0 }]);
      // An error whose class name cannot be sent is counted, the others arrive.
      expect(link.dropped).toBe(CLASS_ERRORS);
      expect(link.sent).toBe(OTHER_ERRORS);
      expect(payload.groups.every((group) => group.class === 'Error' && !('code' in group))).toBe(
        true,
      );
    },
  );

  it('are in no body of the redacted error messages, linked to the same error groups (CORE-1136)', async () => {
    const errors = await intake();
    const content = await intake();
    const link = createPharnExporter({ key: KEY, url: errors.url });
    const messages = createPharnContentExporter({ key: KEY, url: content.url });
    await replay(link.listener, messages.listener);
    await Promise.all([link.close(), messages.close()]);
    expect(content.requests).toHaveLength(1);
    expectNoMarkers(bodies(content));

    type Attributes = { key: string; value: { stringValue: string } }[];
    const { resourceLogs } = JSON.parse(bodies(content)) as {
      resourceLogs: {
        resource: { attributes: Attributes };
        scopeLogs: { logRecords: { attributes: Attributes }[] }[];
      }[];
    };
    const records = resourceLogs.flatMap(({ scopeLogs }) =>
      scopeLogs.flatMap(({ logRecords }) => logRecords),
    );
    // The app names no commit.
    expect(resourceLogs.flatMap(({ resource }) => resource.attributes)).toEqual([]);
    for (const { attributes } of records) {
      expect(attributes.map(({ key }) => key)).toEqual([
        'exception.type',
        'exception.message',
        'phargus.error.signature',
      ]);
    }
    const { groups } = JSON.parse(bodies(errors)) as PharnPayload;
    expect(new Set(records.map(({ attributes }) => attributes[2]?.value.stringValue))).toEqual(
      new Set(groups.map(({ signature }) => signature)),
    );
    expect(messages.sent).toBe(records.length);
    // An error whose class name cannot be sent has no group, so its message is not sent either.
    expect(messages.dropped).toBe(CLASS_ERRORS);
  });

  it.each([1, 2] as const)(
    'are in no body or warning of the in-process reporter for Next.js with schema version %i',
    async (version) => {
      const errors = await intake();
      const warnings: string[] = [];
      const report = (error: unknown): void =>
        reportNextError(error, { path: PATH, headers: { cookie: PASSWORD } }, undefined, {
          env: {
            PHARGUS_PHARN_KEY: KEY,
            PHARGUS_PHARN_URL: errors.url,
            PHARGUS_PHARN_SCHEMA_VERSION: String(version),
          },
          onError: ({ message }) => warnings.push(message),
        });
      report(new ({ [TOKEN]: class extends Error {} }[TOKEN] as ErrorConstructor)(EMAIL));
      const named = {
        [TOKEN]: () => Object.assign(new Error(`${PASSWORD} ${EMAIL}`), { code: HEX }),
      };
      report(named[TOKEN]?.());
      await waitFor(() => errors.requests.length > 0, 10_000, 'one request');
      expect(errors.requests).toHaveLength(1);
      expectNoMarkers(bodies(errors));
      expectBodyOf(version, JSON.parse(bodies(errors)) as PharnPayload | PharnPayloadV2);
      expect(warnings).toHaveLength(1);
      expectNoMarkers(warnings.join());
    },
  );
});
