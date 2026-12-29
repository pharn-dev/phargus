import { hostname } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AggregatedWindow, SpanRecord } from '../collector/index.js';
import { startIntake, type Intake } from '../pharn/fixtures/intake.js';
import {
  createPharnExporter,
  reportNextError,
  type NextErrorReporterOptions,
} from '../pharn/index.js';
import { PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE } from '../pharn/next.js';
import { resolveOtlpExporterOptions } from './otlp-exporter-options.js';
import {
  createOtlpMetricsExporter,
  createOtlpTraceExporter,
  toOtlpMetrics,
  toOtlpTraces,
  type OtlpProfile,
  type OtlpTracesRequest,
} from './index.js';

// CORE-1130: the metadata profile, what forces it, and the default profile left as it was.

const KEY = ['test', 'key', 'profile'].join('-');

const SPAN: SpanRecord = {
  type: 'span',
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  name: 'GET /users/42',
  method: 'GET',
  path: '/users/42',
  statusCode: 200,
  startTimeMs: 1_700_000_000_123,
  durationNs: 1_234_567,
};
const ROUTED: SpanRecord = { ...SPAN, route: '/users/:id' };

const WINDOW: AggregatedWindow = {
  start: 1_700_000_000_000,
  end: 1_700_000_010_000,
  count: 10,
  late: 0,
  eventLoop: { max: 5, p99: 4, mean: 2, min: 1, p50: 2 },
  memory: { heapUsedLast: 1, heapUsedMax: 2, rssLast: 3, rssMax: 4 },
  gc: {
    count: 1,
    totalPause: 1,
    maxPause: 1,
    kinds: { minor: 1, major: 0, incremental: 0, weakcb: 0 },
  },
  backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
  dropped: { samples: 0, spans: 0 },
} as unknown as AggregatedWindow;

/** Where the process is marked as having a key (`src/shared/pharn-key.ts`): cleared after each test. */
const KEY_MARK = Symbol.for('pharn-node-diagnostics.pharnKey');

const intakes: Intake[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(globalThis, KEY_MARK);
  await Promise.all(intakes.splice(0).map((intake) => intake.close()));
});

/** What a trace and a metrics exporter send to a loopback endpoint, as text. */
async function sent(profile?: OtlpProfile): Promise<string> {
  const intake = await startIntake();
  intakes.push(intake);
  const options = { url: intake.url, ...(profile === undefined ? {} : { profile }) };
  const traces = createOtlpTraceExporter(options);
  const metrics = createOtlpMetricsExporter(options);
  traces.export(ROUTED);
  metrics.export(WINDOW);
  await Promise.all([traces.close(), metrics.close()]);
  expect(intake.requests).toHaveLength(2);
  return intake.requests.map((request) => request.body).join('\n');
}

/** Reports an error; the link's own request does not matter here, so its failure is ignored. */
function reportNext(options: NextErrorReporterOptions): void {
  reportNextError(new Error('x'), undefined, undefined, { ...options, onError: () => undefined });
}

const PRIVATE = ['url.path', '/users/42', 'host.name', 'process.pid'];

function expectMetadata(text: string): void {
  for (const part of [...PRIVATE, hostname()]) expect(text).not.toContain(part);
  expect(text).toContain('"name":"GET /users/:id"');
}

function spanOf(record: SpanRecord, profile?: OtlpProfile) {
  const request = toOtlpTraces(record, profile === undefined ? {} : { profile });
  return request.resourceSpans[0].scopeSpans[0].spans[0];
}

function noKeyInEnvironment(): void {
  vi.stubEnv(PHARN_KEY_VARIABLE, undefined);
  vi.stubEnv(PHARN_PREVIEW_KEY_VARIABLE, undefined);
}

/** Creates a trace exporter now; each call then sends one batch and gives the span name it carried. */
async function traceSender(): Promise<() => Promise<string | undefined>> {
  const intake = await startIntake();
  intakes.push(intake);
  const exporter = createOtlpTraceExporter({ url: intake.url });
  return async () => {
    exporter.export(ROUTED);
    await exporter.flush();
    const body = JSON.parse(intake.requests.at(-1)?.body ?? '') as OtlpTracesRequest;
    return body.resourceSpans[0].scopeSpans[0].spans[0]?.name;
  };
}

function instanceIdOf(serviceInstanceId: string, profile: OtlpProfile): unknown {
  const request = toOtlpMetrics(WINDOW, { serviceInstanceId, profile });
  const { attributes } = request.resourceMetrics[0].resource;
  return attributes.find(({ key }) => key === 'service.instance.id')?.value;
}

function resourceKeys(profile?: OtlpProfile): string[] {
  const request = toOtlpMetrics(WINDOW, profile === undefined ? {} : { profile });
  return request.resourceMetrics[0].resource.attributes.map(({ key }) => key);
}

// Built here, so no secret scanner reads them as credentials.
const TOKEN = 'aB3d'.repeat(9);
const BASE64URL = 'Kq7_mZ-4tR'.repeat(4);
const BOT = `bot${'1234567890'}:${'AAHk'.repeat(8)}`;
const UUID = '123e4567-e89b-12d3-a456-426614174000';

function commitOf(attributes: { key: string; value: unknown }[]): unknown {
  return attributes.find(({ key }) => key === 'vcs.ref.head.revision')?.value;
}

describe('the default profile is unchanged', () => {
  it('names a span by method and path and sends no route', () => {
    const expected = {
      traceId: SPAN.traceId,
      spanId: SPAN.spanId,
      name: 'GET /users/42',
      kind: 2,
      startTimeUnixNano: '1700000000123000000',
      endTimeUnixNano: '1700000000124234567',
      attributes: [
        { key: 'http.request.method', value: { stringValue: 'GET' } },
        { key: 'url.path', value: { stringValue: '/users/42' } },
        { key: 'http.response.status_code', value: { intValue: '200' } },
      ],
      status: { code: 0 },
    };
    expect(spanOf(ROUTED)).toEqual(expected);
    expect(spanOf(ROUTED, 'default')).toEqual(expected);
  });

  it('keeps host.name and process.pid on metrics', () => {
    const keys = ['service.name', 'service.instance.id', 'host.name', 'process.pid'];
    expect(resourceKeys()).toEqual(keys);
    expect(resourceKeys('default')).toEqual(keys);
  });

  it('sends a commit as the item carries it', () => {
    const commit = 'alice@example.com';
    const traces = toOtlpTraces({ ...SPAN, commit });
    const metrics = toOtlpMetrics({ ...WINDOW, commit });
    expect(commitOf(traces.resourceSpans[0].resource.attributes)).toEqual({ stringValue: commit });
    expect(commitOf(metrics.resourceMetrics[0].resource.attributes)).toEqual({
      stringValue: commit,
    });
  });

  it('sends serviceInstanceId as set', () => {
    const id = `${hostname()}-1`;
    expect(instanceIdOf(id, 'default')).toEqual({ stringValue: id });
  });

  it('is what both exporters send with no key, or an empty one', async () => {
    vi.stubEnv(PHARN_KEY_VARIABLE, '');
    vi.stubEnv(PHARN_PREVIEW_KEY_VARIABLE, undefined);
    const text = await sent();
    for (const part of PRIVATE) expect(text).toContain(part);
    expect(text).not.toContain('http.route');
  });
});

describe('the metadata profile', () => {
  it('names a span by method and route template, or by method alone', () => {
    const method = { key: 'http.request.method', value: { stringValue: 'GET' } };
    const status = { key: 'http.response.status_code', value: { intValue: '200' } };
    expect(spanOf(SPAN, 'metadata')).toMatchObject({ name: 'GET', attributes: [method, status] });
    expect(spanOf(ROUTED, 'metadata')).toMatchObject({
      name: 'GET /users/:id',
      attributes: [method, { key: 'http.route', value: { stringValue: '/users/:id' } }, status],
    });
  });

  it('names a span of an outgoing request by its method: no path, no host (CORE-1134)', () => {
    const client: SpanRecord = { ...SPAN, kind: 'client', host: 'api.internal' };
    expect(spanOf(client)?.attributes).toContainEqual({
      key: 'server.address',
      value: { stringValue: 'api.internal' },
    });
    const text = JSON.stringify(spanOf(client, 'metadata'));
    expect(text).toContain('"name":"GET"');
    for (const part of [...PRIVATE, 'server.address', 'api.internal']) {
      expect(text).not.toContain(part);
    }
  });

  it('never sends a method that is not an HTTP method', () => {
    const forged = spanOf({ ...SPAN, method: 'GET /users/42' }, 'metadata');
    expect(forged?.name).toBe('HTTP');
    expect(forged?.attributes[0]?.value).toEqual({ stringValue: '_OTHER' });
    expect(JSON.stringify(forged)).not.toContain('/users/42');
  });

  // The templates Express 4 and 5 accept, as `pharn-node-diagnostics/express` records them.
  it.each([
    '/',
    '/users/:id',
    '/@:handle',
    '/npm/:pkg@:version.tgz',
    '/files/*',
    '/files/*splat',
    '/ab?cd',
    '/ab(cd)?e',
    '/a{/:b}',
    '/a,/b/:id',
    '/flights/:from-:to',
    '/user/:id(\\d+)',
    '/:id([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})',
    '/convertBase64ToUtf8String/:id',
    '/api/2024-10-01/oauth2/callback',
    '/.well-known/openid-configuration',
    String(/^\/x\/(\d+)$/),
    String(/^\/(?=admin)(?!api)(?<year>\d{4})\s?$/i),
    String(/^\/(\w+)@(\w+)\.com$/),
  ])('sends the route template %s', (route) => {
    const span = spanOf({ ...SPAN, route }, 'metadata');
    expect(span?.name).toBe(`GET ${route}`);
    expect(span?.attributes).toContainEqual({ key: 'http.route', value: { stringValue: route } });
  });

  it.each([
    ['nothing', ''],
    ['a space', '/a b'],
    ['a line break', '/a\nb'],
    ['a control character', '/a\u0000b'],
    ['a token', `/webhook/${TOKEN}`],
    ['a token in one path of an array', `/a,/webhook/${TOKEN}`],
    ['a base64url token', `/webhook/${BASE64URL}`],
    ['a Telegram bot token', `/${BOT}`],
    ['a UUID', `/hook/${UUID}`],
    ['an uppercase UUID after a word', `/webhook-${UUID.toUpperCase()}`],
    ['an email address', '/u/alice@example.com/x'],
    ['an encoded email address', '/u/alice%40example.com'],
    ['an email address in a regular expression', String(/^\/u\/alice@example\.com$/)],
    ['a query', '/reset?email=alice'],
    ['a forged line', 'alice@example.com /srv/a?x=1'],
  ])('sends a span whose route holds %s as one with no route', (_, route) => {
    expect(spanOf({ ...SPAN, route }, 'metadata')).toEqual(spanOf(SPAN, 'metadata'));
  });

  it('answers on long hostile routes: a pattern that backtracks would time this out', () => {
    for (const part of ['a', '1', 'a1', '-', 'a@', 'a.', '%40a', '?a', '0123abcd-']) {
      const route = `a@?${part.repeat(100_000)}`;
      expect(spanOf({ ...SPAN, route }, 'metadata')?.name.startsWith('GET')).toBe(true);
    }
  });

  it('leaves out a commit that is not one, on spans and windows', () => {
    const keys = (commit: string) => {
      const spans = toOtlpTraces({ ...SPAN, commit }, { profile: 'metadata' });
      const windows = toOtlpMetrics({ ...WINDOW, commit }, { profile: 'metadata' });
      return [
        commitOf(spans.resourceSpans[0].resource.attributes),
        commitOf(windows.resourceMetrics[0].resource.attributes),
      ];
    };
    expect(keys('alice@example.com')).toEqual([undefined, undefined]);
    expect(keys('abcdef1')).toEqual([{ stringValue: 'abcdef1' }, { stringValue: 'abcdef1' }]);
  });

  it('leaves host.name and process.pid out of metrics', () => {
    expect(resourceKeys('metadata')).toEqual(['service.name', 'service.instance.id']);
  });

  it.each([
    ['4', '0F8FAD5B-D9CB-469F-A165-70867728950E'],
    ['5', '2ed6657d-e927-568b-95e1-2665a8aea6a2'],
    ['7', '017f22e2-79b0-7cc3-98c4-dc0c0c07398f'],
    ['8', 'c4719afa-76fa-848b-aeca-99e673688584'],
  ])('sends a version %s UUID as serviceInstanceId as set', (_version, uuid) => {
    expect(instanceIdOf(uuid, 'metadata')).toEqual({ stringValue: uuid });
  });

  // Versions 1 and 6 can hold the machine's MAC address.
  it.each([
    ['a version 1 UUID', UUID, '986c0dc9-56dc-822b-ad8f-698661b9eb1e'],
    [
      'a version 6 UUID',
      '1ec9414c-232a-6b00-b3c8-9e6bdeced846',
      'e40690d7-1aa8-8baf-a44d-44c8e10829e8',
    ],
    [
      'the nil UUID',
      '00000000-0000-0000-0000-000000000000',
      '12b9377c-be7e-8c94-a8a7-0d9d23929523',
    ],
  ])('sends %s as serviceInstanceId as a UUID made from its hash', (_name, uuid, hashed) => {
    expect(instanceIdOf(uuid, 'metadata')).toEqual({ stringValue: hashed });
  });

  it('sends a serviceInstanceId that is not a UUID as one made from its hash', () => {
    const uuid = '0F8FAD5B-D9CB-469F-A165-70867728950E';
    // Fixed values: another one after an upgrade would split an instance's series in two.
    expect(instanceIdOf('web-1', 'metadata')).toEqual({
      stringValue: 'c4719afa-76fa-848b-aeca-99e673688584',
    });
    expect(instanceIdOf(`web-1-${uuid}`, 'metadata')).toEqual({
      stringValue: 'bcc7e1d8-cdb9-8f50-ad3f-6167057f0fe0',
    });
  });

  it('is what both exporters send when asked for', async () => {
    expectMetadata(await sent('metadata'));
  });

  it.each([PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE])(
    'is forced by %s, with an endpoint that is not pharn.dev and the default profile asked for',
    async (variable) => {
      vi.stubEnv(variable, KEY);
      expectMetadata(await sent());
      expectMetadata(await sent('default'));
    },
  );

  it('is forced by a key set after the exporter was created, and stays when it is deleted', async () => {
    noKeyInEnvironment();
    const send = await traceSender();
    expect(await send()).toBe('GET /users/42');
    vi.stubEnv(PHARN_KEY_VARIABLE, KEY);
    expect(await send()).toBe('GET /users/:id');
    vi.stubEnv(PHARN_KEY_VARIABLE, undefined);
    expect(await send()).toBe('GET /users/:id');
  });

  it('is forced by a key deleted before the first batch', async () => {
    noKeyInEnvironment();
    vi.stubEnv(PHARN_KEY_VARIABLE, KEY);
    const send = await traceSender();
    vi.stubEnv(PHARN_KEY_VARIABLE, undefined);
    expect(await send()).toBe('GET /users/:id');
  });

  it.each<[string, (url: string) => unknown]>([
    ['createPharnExporter({ key })', (url) => createPharnExporter({ key: KEY, url }).close()],
    ['reportNextError with key', (url) => reportNext({ key: KEY, url, env: {} })],
    [
      'reportNextError with previewKey',
      (url) => reportNext({ previewKey: KEY, url, env: { VERCEL_ENV: 'preview' } }),
    ],
    [
      'reportNextError with env',
      (url) =>
        reportNext({ env: { [PHARN_KEY_VARIABLE]: KEY, PHARN_NODE_DIAGNOSTICS_PHARN_URL: url } }),
    ],
  ])('is forced from the next batch on by %s', async (_name, giveKey) => {
    noKeyInEnvironment();
    const link = await startIntake();
    intakes.push(link);
    const send = await traceSender();
    expect(await send()).toBe('GET /users/42');
    await giveKey(link.url);
    expect(await send()).toBe('GET /users/:id');
  });

  it.each([
    ['https://pharn.dev/v1/traces', 'metadata'],
    ['https://eu.pharn.dev/v1/traces', 'metadata'],
    ['https://PHARN.dev./v1/traces', 'metadata'],
    ['https://notpharn.dev/v1/traces', 'default'],
    ['https://pharn.dev.example.com/v1/traces', 'default'],
  ])('for the endpoint %s the profile is %s', (url, profile) => {
    expect(resolveOtlpExporterOptions({ url }).profile).toBe(profile);
  });

  it('refuses an unknown profile everywhere, without quoting it, even with a key set', () => {
    vi.stubEnv(PHARN_KEY_VARIABLE, KEY);
    const options = { url: 'http://127.0.0.1:1/', profile: 'meta-data' as OtlpProfile };
    for (const make of [
      () => createOtlpTraceExporter(options),
      () => createOtlpMetricsExporter(options),
      () => toOtlpTraces(SPAN, options),
      () => toOtlpMetrics(WINDOW, options),
    ]) {
      expect(make).toThrow(new TypeError("profile must be 'default' or 'metadata'"));
    }
  });
});
