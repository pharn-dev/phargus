import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AggregatedWindow, SpanRecord } from '../collector/index.js';
import { startIntake, type Intake } from '../pharn/fixtures/intake.js';
import {
  createOtlpMetricsExporter,
  createOtlpTraceExporter,
  toOtlpMetrics,
  toOtlpTraces,
  type OtlpProfile,
} from './index.js';
import type { OtlpKeyValue } from './otlp-types.js';

// CORE-1132: `service.name` and `service.version` on the OTLP resource, from the options and from the
// OpenTelemetry variables of the process that creates the exporter.

const SHA = 'fa1eade47b73733d6312d5abfad33ce9e4068081';
// Built here, so no secret scanner reads it as a credential.
const TOKEN = ['ghp', 'aB3d'.repeat(9)].join('_');
const KEY = ['test', 'key', 'service'].join('-');

const SPAN: SpanRecord = {
  type: 'span',
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  name: 'GET /',
  method: 'GET',
  path: '/',
  statusCode: 200,
  startTimeMs: 1_700_000_000_123,
  durationNs: 1_234_567,
};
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
};

type Service = { name: unknown; version: unknown };

function serviceOf(attributes: readonly OtlpKeyValue[]): Service {
  const value = (key: string) =>
    (attributes.find((a) => a.key === key)?.value as { stringValue?: string } | undefined)
      ?.stringValue;
  return { name: value('service.name'), version: value('service.version') };
}

/** The service on a metrics and on a traces request built with `options`. */
function converted(options: {
  serviceName?: string;
  serviceVersion?: string;
  profile?: OtlpProfile;
}): Service[] {
  return [
    serviceOf(toOtlpMetrics(WINDOW, options).resourceMetrics[0].resource.attributes),
    serviceOf(toOtlpTraces(SPAN, options).resourceSpans[0].resource.attributes),
  ];
}

const intakes: Intake[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  // The mark a key leaves on the process (`src/shared/pharn-key.ts`).
  Reflect.deleteProperty(globalThis, Symbol.for('pharn-node-diagnostics.pharnKey'));
  await Promise.all(intakes.splice(0).map((intake) => intake.close()));
});

/** The service a metrics and a trace exporter send to a loopback endpoint. */
async function sent(options: { serviceName?: string } = {}): Promise<Service[]> {
  const intake = await startIntake();
  intakes.push(intake);
  const metrics = createOtlpMetricsExporter({ url: intake.url, ...options });
  metrics.export(WINDOW);
  await metrics.close();
  const traces = createOtlpTraceExporter({ url: intake.url, ...options });
  traces.export(SPAN);
  await traces.close();
  expect(intake.requests).toHaveLength(2);
  const [metricsBody, tracesBody] = intake.requests.map(({ body }) => body);
  return [
    serviceOf(
      (JSON.parse(metricsBody ?? '') as ReturnType<typeof toOtlpMetrics>).resourceMetrics[0]
        .resource.attributes,
    ),
    serviceOf(
      (JSON.parse(tracesBody ?? '') as ReturnType<typeof toOtlpTraces>).resourceSpans[0].resource
        .attributes,
    ),
  ];
}

function twice(service: Service): Service[] {
  return [service, service];
}

describe('the exporters', () => {
  it('take service.name from the option, OTEL_SERVICE_NAME, the service.name attribute, then pharn-node-diagnostics', async () => {
    const version = undefined;
    vi.stubEnv('OTEL_SERVICE_NAME', 'from-variable');
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'service.name=from-list');
    expect(await sent({ serviceName: 'pharn-node-diagnostics' })).toEqual(
      twice({ name: 'pharn-node-diagnostics', version }),
    );
    expect(await sent()).toEqual(twice({ name: 'from-variable', version }));
    vi.stubEnv('OTEL_SERVICE_NAME', '');
    expect(await sent()).toEqual(twice({ name: 'from-list', version }));
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', '');
    expect(await sent()).toEqual(twice({ name: 'pharn-node-diagnostics', version }));
  });

  it('send service.version from OTEL_RESOURCE_ATTRIBUTES', async () => {
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'service.version=1.4.2');
    expect(await sent()).toEqual(twice({ name: 'pharn-node-diagnostics', version: '1.4.2' }));
  });

  it('with a pharn.dev key leave out a service.version that looks like a token, and only that', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', KEY);
    vi.stubEnv('OTEL_SERVICE_NAME', 'orders');
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', `service.version=${TOKEN}`);
    expect(await sent()).toEqual(twice({ name: 'orders', version: undefined }));
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'service.version=1.4.2');
    expect(await sent()).toEqual(twice({ name: 'orders', version: '1.4.2' }));
  });

  it('warn once each for a malformed list, without quoting it, and still send', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    vi.stubEnv('OTEL_SERVICE_NAME', 'orders');
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'service.version=1.4.2,marker');
    expect(await sent()).toEqual(twice({ name: 'orders', version: undefined }));
    expect(warn).toHaveBeenCalledTimes(2);
    for (const [message] of warn.mock.calls) {
      expect(message).toContain('OTLP exporter: ignoring OTEL_RESOURCE_ATTRIBUTES');
      expect(message).not.toContain('marker');
    }
  });
});

describe('toOtlpMetrics and toOtlpTraces', () => {
  it('read no environment variable', () => {
    vi.stubEnv('OTEL_SERVICE_NAME', 'orders');
    vi.stubEnv('OTEL_RESOURCE_ATTRIBUTES', 'service.version=1.4.2');
    expect(converted({})).toEqual(twice({ name: 'pharn-node-diagnostics', version: undefined }));
  });

  it.each(['1.4.2', '2026.12.24-rc1', SHA])(
    'send the service version %s with both profiles',
    (version) => {
      for (const profile of ['default', 'metadata'] as const) {
        expect(converted({ serviceName: 'orders', serviceVersion: version, profile })).toEqual(
          twice({ name: 'orders', version }),
        );
      }
    },
  );

  it.each([
    ['a token', TOKEN],
    ['a version with a full sha in it', `1.4.2+${SHA}`],
  ])('leave out %s with the metadata profile only', (_label, version) => {
    expect(converted({ serviceVersion: version })).toEqual(
      twice({ name: 'pharn-node-diagnostics', version }),
    );
    expect(converted({ serviceVersion: version, profile: 'metadata' })).toEqual(
      twice({ name: 'pharn-node-diagnostics', version: undefined }),
    );
  });

  it('send the service name as set with the metadata profile', () => {
    const [metrics, traces] = converted({ serviceName: TOKEN, profile: 'metadata' });
    expect([metrics?.name, traces?.name]).toEqual([TOKEN, TOKEN]);
  });
});
