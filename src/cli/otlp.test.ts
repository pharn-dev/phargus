import { hostname } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpanRecord } from '../collector/index.js';
import { resolveOtlpExporterOptions } from '../otel/otlp-exporter-options.js';
import { startIntake, type Intake } from '../pharn/fixtures/intake.js';
import { openOtlp, otlpLine, otlpWarning, type OpenedOtlp } from './otlp.js';
import type { OtlpDestination } from './otlp-options.js';

// CORE-1128: the exporters `pharn-node-diagnostics serve` opens for one OTLP destination.

let target: Intake;
let opened: OpenedOtlp | undefined;

beforeEach(async () => {
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', undefined);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY', undefined);
  Reflect.deleteProperty(globalThis, Symbol.for('pharn-node-diagnostics.pharnKey'));
  target = await startIntake();
});
afterEach(async () => {
  await opened?.close();
  opened = undefined;
  await target.close();
  vi.unstubAllEnvs();
});

function destinationOf(origin: string, overrides: Partial<OtlpDestination> = {}): OtlpDestination {
  return {
    kind: 'endpoint',
    source: 'test',
    origin,
    metricsUrl: `${origin}/v1/metrics`,
    tracesUrl: `${origin}/v1/traces`,
    headers: {},
    overridden: [],
    ...overrides,
  };
}

function open(kind: OtlpDestination['kind'], lines: string[] = []): OpenedOtlp {
  const { origin } = new URL(target.url);
  opened = openOtlp(destinationOf(origin, { kind }), (line) => lines.push(line));
  return opened;
}

const span: SpanRecord = {
  type: 'span',
  traceId: 'a'.repeat(32),
  spanId: 'b'.repeat(16),
  name: 'GET /users/42',
  method: 'GET',
  path: '/users/42',
  startTimeMs: 1000,
  durationNs: 5,
  statusCode: 200,
};

function emitSpan(otlp: OpenedOtlp): void {
  for (const { span: listen } of otlp.listeners) listen?.(span);
}

describe('openOtlp', () => {
  it('listens for windows and spans', () => {
    const { listeners } = open('endpoint');
    expect(listeners.map((listener) => Object.keys(listener))).toEqual([['window'], ['span']]);
  });

  it('asks for the metadata profile itself for the observatory, with no key in the process', async () => {
    const otlp = open('observatory');
    emitSpan(otlp);
    await otlp.close();
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0]?.body).not.toContain('/users/42');
    expect(target.requests[0]?.body).not.toContain(hostname());
  });

  it('counts what a partial success rejected as dropped', async () => {
    target.respond((res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ partialSuccess: { rejectedSpans: '1', errorMessage: 'no' } }));
    });
    const lines: string[] = [];
    const otlp = open('endpoint', lines);
    emitSpan(otlp);
    emitSpan(otlp);
    await otlp.close();
    expect([otlp.sent, otlp.dropped]).toEqual([0, 1]);
    expect(lines).toHaveLength(1);
  });

  it('reports one failure per streak, and again after a success', async () => {
    let status = 400;
    target.respond((res) => {
      res.writeHead(status).end();
    });
    const lines: string[] = [];
    const otlp = open('endpoint', lines);
    let settled = 0;
    // The queue sends a batch one second after its first item.
    const deliver = async (): Promise<void> => {
      emitSpan(otlp);
      settled += 1;
      await vi.waitFor(() => expect(otlp.sent + otlp.dropped).toBe(settled), { timeout: 10_000 });
    };
    await deliver();
    await deliver();
    expect(lines).toHaveLength(1);
    status = 200;
    await deliver();
    status = 400;
    await deliver();
    expect(lines).toHaveLength(2);
    expect([otlp.sent, otlp.dropped]).toEqual([1, 3]);
  }, 30_000);

  it('throws when a header cannot be sent', () => {
    const { origin } = new URL(target.url);
    expect(() =>
      openOtlp(destinationOf(origin, { headers: { 'content-encoding': 'gzip' } }), () => undefined),
    ).toThrow(TypeError);
  });
});

describe('otlpLine', () => {
  const KEY_SET = ': metadata only, because a pharn.dev key is set';
  const ON_PHARN = ': metadata only, because the endpoint is on pharn.dev';
  const EVERYTHING = ', with request paths, the host name and the pid';
  it.each<[string, string | undefined, string]>([
    ['https://backend.example', 'PHARN_NODE_DIAGNOSTICS_PHARN_KEY', KEY_SET],
    ['https://backend.example', 'PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY', KEY_SET],
    ['https://pharn.dev', undefined, ON_PHARN],
    ['https://eu.pharn.dev', undefined, ON_PHARN],
    ['https://backend.example', undefined, EVERYTHING],
    ['https://notpharn.dev', undefined, EVERYTHING],
  ])('for the endpoint %s with the key variable %s ends with "%s"', (origin, variable, end) => {
    if (variable !== undefined) vi.stubEnv(variable, 'test-key');
    const destination = destinationOf(origin);
    expect(otlpLine(destination)).toBe(`sending OTLP metrics and traces to ${origin} (test)${end}`);
    // The line says what the exporter does. Resolving the options sends nothing.
    const { profile } = resolveOtlpExporterOptions({ url: destination.tracesUrl });
    expect(profile).toBe(end === EVERYTHING ? 'default' : 'metadata');
  });

  it('for the observatory says metadata only', () => {
    const line = otlpLine(destinationOf('https://pharn.dev', { kind: 'observatory' }));
    expect(line).toBe(
      'sending OTLP metrics and traces to https://pharn.dev (test): metadata only, no request paths, host name or pid',
    );
  });
});

describe('otlpWarning', () => {
  const START = 'warning: test is on and OTLP goes to one destination: ';
  it.each<[readonly string[], string | undefined]>([
    [[], undefined],
    [['OTEL_EXPORTER_OTLP_ENDPOINT'], `${START}OTEL_EXPORTER_OTLP_ENDPOINT is ignored`],
    [
      ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS'],
      `${START}OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS are ignored`,
    ],
  ])('for %j', (overridden, line) => {
    expect(otlpWarning(destinationOf('https://pharn.dev', { overridden }))).toBe(line);
  });
});
