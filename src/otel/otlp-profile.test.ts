import { hostname } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AggregatedWindow, SpanRecord } from '../collector/index.js';
import { startIntake, type Intake } from '../pharn/fixtures/intake.js';
import { PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE } from '../pharn/next.js';
import { resolveOtlpExporterOptions } from './otlp-exporter-options.js';
import {
  createOtlpMetricsExporter,
  createOtlpTraceExporter,
  toOtlpMetrics,
  toOtlpTraces,
  type OtlpProfile,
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

const intakes: Intake[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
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

const PRIVATE = ['url.path', '/users/42', 'host.name', 'process.pid'];

function expectMetadata(text: string): void {
  for (const part of [...PRIVATE, hostname()]) expect(text).not.toContain(part);
  expect(text).toContain('"name":"GET /users/:id"');
}

function spanOf(record: SpanRecord, profile?: OtlpProfile) {
  const request = toOtlpTraces(record, profile === undefined ? {} : { profile });
  return request.resourceSpans[0].scopeSpans[0].spans[0];
}

function resourceKeys(profile?: OtlpProfile): string[] {
  const request = toOtlpMetrics(WINDOW, profile === undefined ? {} : { profile });
  return request.resourceMetrics[0].resource.attributes.map(({ key }) => key);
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

  it('never sends a method that is not an HTTP method', () => {
    const forged = spanOf({ ...SPAN, method: 'GET /users/42' }, 'metadata');
    expect(forged?.name).toBe('HTTP');
    expect(forged?.attributes[0]?.value).toEqual({ stringValue: '_OTHER' });
    expect(JSON.stringify(forged)).not.toContain('/users/42');
  });

  it('leaves host.name and process.pid out of metrics', () => {
    expect(resourceKeys('metadata')).toEqual(['service.name', 'service.instance.id']);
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
