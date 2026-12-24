import { hostname } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpanRecord } from '../collector/index.js';
import { startIntake, type Intake } from '../pharn/fixtures/intake.js';
import { openOtlp, type OpenedOtlp } from './otlp.js';
import type { OtlpDestination } from './otlp-options.js';

// CORE-1128: the exporters `phargus serve` opens for one OTLP destination.

let target: Intake;
let opened: OpenedOtlp | undefined;

beforeEach(async () => {
  vi.stubEnv('PHARGUS_PHARN_KEY', undefined);
  vi.stubEnv('PHARGUS_PHARN_PREVIEW_KEY', undefined);
  Reflect.deleteProperty(globalThis, Symbol.for('phargus.pharnKey'));
  target = await startIntake();
});
afterEach(async () => {
  await opened?.close();
  opened = undefined;
  await target.close();
  vi.unstubAllEnvs();
});

function open(kind: OtlpDestination['kind'], lines: string[] = []): OpenedOtlp {
  const { origin } = new URL(target.url);
  opened = openOtlp(
    {
      kind,
      source: 'test',
      origin,
      metricsUrl: `${origin}/v1/metrics`,
      tracesUrl: `${origin}/v1/traces`,
      headers: {},
      overridden: undefined,
    },
    (line) => lines.push(line),
  );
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
      openOtlp(
        {
          kind: 'endpoint',
          source: 'test',
          origin,
          metricsUrl: origin,
          tracesUrl: origin,
          headers: { 'content-encoding': 'gzip' },
          overridden: undefined,
        },
        () => undefined,
      ),
    ).toThrow(TypeError);
  });
});
