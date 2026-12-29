import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpanRecord } from '../collector/index.js';
import { resolveOtlpExporterOptions } from '../otel/otlp-exporter-options.js';
import { startIntake, type Intake } from '../../test/intake.js';
import { openOtlp, otlpLine, type OpenedOtlp } from './otlp.js';
import type { OtlpDestination } from './otlp-options.js';

// CORE-1128: the exporters `pharn-node-diagnostics serve` opens for one OTLP destination.

let target: Intake;
let opened: OpenedOtlp | undefined;

beforeEach(async () => {
  target = await startIntake();
});
afterEach(async () => {
  await opened?.close();
  opened = undefined;
  await target.close();
});

function destinationOf(origin: string, overrides: Partial<OtlpDestination> = {}): OtlpDestination {
  return {
    source: 'test',
    origin,
    metricsUrl: `${origin}/v1/metrics`,
    tracesUrl: `${origin}/v1/traces`,
    headers: {},
    ...overrides,
  };
}

function open(lines: string[] = []): OpenedOtlp {
  const { origin } = new URL(target.url);
  opened = openOtlp(destinationOf(origin), (line) => lines.push(line));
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
    const { listeners } = open();
    expect(listeners.map((listener) => Object.keys(listener))).toEqual([['window'], ['span']]);
  });

  it('sends the request path, as the start line says', async () => {
    const otlp = open();
    emitSpan(otlp);
    await otlp.close();
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0]?.body).toContain('/users/42');
  });

  it('counts what a partial success rejected as dropped', async () => {
    target.respond((res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ partialSuccess: { rejectedSpans: '1', errorMessage: 'no' } }));
    });
    const lines: string[] = [];
    const otlp = open(lines);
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
    const otlp = open(lines);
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
  it('names the origin, what chose it and the request data that leaves', () => {
    const destination = destinationOf('https://backend.example');
    expect(otlpLine(destination)).toBe(
      'sending OTLP metrics and traces to https://backend.example (test), with request paths, the host name and the pid',
    );
    // The line says what the exporter does. Resolving the options sends nothing.
    expect(resolveOtlpExporterOptions({ url: destination.tracesUrl }).profile).toBe('default');
  });
});
