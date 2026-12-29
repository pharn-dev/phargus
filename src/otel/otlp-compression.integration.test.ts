import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AggregatedWindow, SpanRecord } from '../collector/index.js';
import { PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE } from '../shared/pharn-key.js';
import { resolveOtlpExporterOptions, type OtlpExporterOptions } from './otlp-exporter-options.js';
import { createOtlpMetricsExporter, createOtlpTraceExporter } from './index.js';

// CORE-1131: OTLP bodies go gzipped when asked for, and to pharn.dev by default.

const VARIABLE = 'OTEL_EXPORTER_OTLP_COMPRESSION';

type GzipCallback = (error: Error | null, body: Buffer) => void;

// The real gzip, counted, unless a test puts its own in `replacement`.
const zlib = vi.hoisted(() => ({
  calls: 0,
  replacement: undefined as ((callback: GzipCallback) => void) | undefined,
}));
vi.mock('node:zlib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:zlib')>();
  return {
    ...actual,
    gzip: (data: string, callback: GzipCallback) => {
      zlib.calls += 1;
      if (zlib.replacement === undefined) actual.gzip(data, callback);
      else zlib.replacement(callback);
    },
  };
});

type Received = { headers: IncomingHttpHeaders; body: Buffer; bytesRead: number };
type Endpoint = { url: string; requests: Received[]; stop: () => Promise<void> };

const endpoints: Endpoint[] = [];

/** A loopback OTLP endpoint that keeps raw bodies; it answers with `statuses` in turn, then 200. */
async function endpoint(...statuses: number[]): Promise<Endpoint> {
  const requests: Received[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { bytesRead } = request.socket;
      requests.push({ headers: request.headers, body: Buffer.concat(chunks), bytesRead });
      response.writeHead(statuses.shift() ?? 200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const started: Endpoint = {
    url: `http://127.0.0.1:${String(port)}/v1/secret-path-segment`,
    requests,
    stop: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  endpoints.push(started);
  return started;
}

/** Where the process is marked as having a key (`src/shared/pharn-key.ts`). */
const KEY_MARK = Symbol.for('pharn-node-diagnostics.pharnKey');

beforeEach(() => {
  for (const name of [VARIABLE, PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE]) {
    vi.stubEnv(name, undefined);
  }
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  zlib.calls = 0;
  zlib.replacement = undefined;
  Reflect.deleteProperty(globalThis, KEY_MARK);
  await Promise.all(endpoints.splice(0).map((started) => started.stop()));
});

const METHODS = ['GET', 'POST', 'PUT', 'DELETE'];
const STATUSES = [200, 201, 204, 404, 500];

/** Spans that differ as real ones do: random-looking ids, varied routes, times and statuses. */
function variedSpans(count: number): SpanRecord[] {
  return Array.from({ length: count }, (_, i) => {
    const hash = createHash('sha256').update(String(i)).digest();
    const hex = hash.toString('hex');
    const method = METHODS[hash.readUInt8(24) % METHODS.length] ?? 'GET';
    const path = `/api/resource-${String(hash.readUInt8(25) % 20)}/${String(hash.readUInt32BE(26))}`;
    return {
      type: 'span',
      traceId: hex.slice(0, 32),
      spanId: hex.slice(32, 48),
      ...(i % 2 === 0 ? {} : { parentSpanId: hex.slice(8, 24) }),
      name: `${method} ${path}`,
      method,
      path,
      statusCode: STATUSES[hash.readUInt8(30) % STATUSES.length] ?? 200,
      startTimeMs: 1_700_000_000_000 + i * 37 + (hash.readUInt8(31) % 37),
      durationNs: hash.readUInt32BE(20),
    };
  });
}

const WINDOW: AggregatedWindow = {
  start: 1_700_000_000_000,
  end: 1_700_000_010_000,
  count: 10,
  late: 0,
  eventLoop: { max: 5, p99: 4, mean: 2 },
  memory: { heapUsedLast: 1, heapUsedMax: 2, rssLast: 3, rssMax: 4 },
  gc: { count: 1, totalPause: 1, maxPause: 1 },
  backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
  dropped: { samples: 0, spans: 0 },
};

function tracer(url: string, extra: Partial<OtlpExporterOptions> = {}) {
  const errors: Error[] = [];
  const exporter = createOtlpTraceExporter({
    url,
    compression: 'gzip',
    backoffMs: 1,
    onError: (error) => errors.push(error),
    ...extra,
  });
  return { exporter, errors };
}

describe('a gzipped request', () => {
  it.each<[string, (options: OtlpExporterOptions) => Promise<void>]>([
    [
      'traces',
      (options) => {
        const exporter = createOtlpTraceExporter(options);
        exporter.export(variedSpans(3));
        return exporter.close();
      },
    ],
    [
      'metrics',
      (options) => {
        const exporter = createOtlpMetricsExporter(options);
        exporter.export(WINDOW);
        return exporter.close();
      },
    ],
  ])('carries %s that decode to the JSON sent without compression', async (_name, send) => {
    const { url, requests } = await endpoint();
    await send({ url, compression: 'none' });
    await send({ url, compression: 'gzip' });
    expect(requests).toHaveLength(2);
    const [plain, gzipped] = requests;
    expect(plain?.headers['content-encoding']).toBeUndefined();
    expect(gzipped?.headers['content-encoding']).toBe('gzip');
    expect(gzipped?.headers['content-type']).toBe('application/json');
    expect(gzipped?.headers['content-length']).toBe(String(gzipped?.body.length));
    expect(gzipped?.headers['transfer-encoding']).toBeUndefined();
    const text = gunzipSync(gzipped?.body ?? '').toString('utf8');
    expect(text).toBe(plain?.body.toString('utf8'));
    expect(JSON.parse(text)).toBeTypeOf('object');
  });

  it('takes at least 70% fewer bytes on the wire for 512 varied spans, headers included', async () => {
    const spans = variedSpans(512);
    expect(new Set(spans.map((span) => span.spanId)).size).toBe(512);
    const wireBytes = async (compression: 'gzip' | 'none'): Promise<number> => {
      const { url, requests } = await endpoint();
      const { exporter } = tracer(url, { compression });
      exporter.export(spans);
      await exporter.close();
      expect(requests).toHaveLength(1);
      expect(exporter.exportedItems).toBe(512);
      return requests[0]?.bytesRead ?? Number.NaN;
    };
    const plain = await wireBytes('none');
    const gzipped = await wireBytes('gzip');
    expect(1 - gzipped / plain).toBeGreaterThanOrEqual(0.7);
  });

  it('is compressed once and sent again as the same bytes after a 503', async () => {
    const { url, requests } = await endpoint(503);
    const { exporter, errors } = tracer(url);
    exporter.export(variedSpans(5));
    await exporter.flush();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.headers['content-encoding']).toBe('gzip');
    expect(requests[1]?.body.equals(requests[0]?.body ?? Buffer.alloc(0))).toBe(true);
    expect(zlib.calls).toBe(1);
    expect(exporter.exportedItems).toBe(5);
    expect(errors).toEqual([]);
    await exporter.close();
  });
});

describe('a batch that cannot be compressed', () => {
  it('fails once, sends nothing and leaves the next batch alone', async () => {
    const { url, requests } = await endpoint();
    const { exporter, errors } = tracer(url, { headers: { authorization: 'Bearer hidden-value' } });
    const failure = new Error('zlib detail');
    zlib.replacement = (callback) => callback(failure, Buffer.alloc(0));
    exporter.export(variedSpans(3));
    await exporter.flush();
    expect(requests).toHaveLength(0);
    expect(zlib.calls).toBe(1);
    expect(exporter.failedBatches).toBe(1);
    expect(exporter.failedItems).toBe(3);
    expect(errors.map((error) => error.message)).toEqual([
      `OTLP export to ${new URL(url).origin} failed: the batch could not be compressed`,
    ]);
    expect(errors[0]?.cause).toBe(failure);
    zlib.replacement = undefined;
    exporter.export(variedSpans(2));
    await exporter.close();
    expect(requests).toHaveLength(1);
    expect(exporter.exportedItems).toBe(2);
  });

  it('fails after timeoutMs when zlib does not answer', async () => {
    const { url, requests } = await endpoint();
    const { exporter, errors } = tracer(url, { timeoutMs: 50 });
    zlib.replacement = () => undefined;
    exporter.export(variedSpans(3));
    await exporter.flush();
    expect(requests).toHaveLength(0);
    expect(exporter.failedItems).toBe(3);
    expect(errors.map((error) => error.message)).toEqual([
      `OTLP export to ${new URL(url).origin} failed: compressing timed out after 50ms`,
    ]);
    await exporter.close();
  });

  it('starts no other compression while zlib is stuck, and sends again once it is not', async () => {
    const { url, requests } = await endpoint();
    const { exporter, errors } = tracer(url, { timeoutMs: 300 });
    let finish: GzipCallback | undefined;
    zlib.replacement = (callback) => {
      finish = callback;
    };
    exporter.export(variedSpans(3));
    await exporter.flush();
    exporter.export(variedSpans(2));
    await exporter.flush();
    const timedOut = `OTLP export to ${new URL(url).origin} failed: compressing timed out after 300ms`;
    expect(errors.map((error) => error.message)).toEqual([timedOut, timedOut]);
    expect([exporter.failedBatches, exporter.failedItems]).toEqual([2, 5]);
    expect(zlib.calls).toBe(1);

    zlib.replacement = undefined;
    exporter.export(variedSpans(1));
    const sent = exporter.flush();
    expect(zlib.calls).toBe(1);
    finish?.(null, Buffer.from('late'));
    await sent;
    expect(zlib.calls).toBe(2);
    expect(requests).toHaveLength(1);
    expect(gunzipSync(requests[0]?.body ?? '').toString('utf8')).toContain('"spanId"');
    expect([exporter.exportedItems, exporter.failedItems]).toEqual([1, 5]);
    await exporter.close();
  });

  it('does not hold close() past closeTimeoutMs, and a late result is ignored', async () => {
    const { url, requests } = await endpoint();
    const { exporter } = tracer(url, { closeTimeoutMs: 100, maxBatchSize: 1 });
    let finish: GzipCallback | undefined;
    zlib.replacement = (callback) => {
      finish = callback;
    };
    exporter.export(variedSpans(3));
    const startedAt = performance.now();
    await exporter.close();
    expect(performance.now() - startedAt).toBeLessThan(3000);
    const counts = () => [exporter.failedItems, exporter.droppedItems, exporter.exportedItems];
    expect(counts()).toEqual([1, 2, 0]);
    expect(finish).toBeDefined();
    finish?.(null, Buffer.from('late'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(counts()).toEqual([1, 2, 0]);
    expect(requests).toHaveLength(0);
  });
});

describe('which compression an exporter uses', () => {
  const PHARN = 'https://pharn.dev/v1/traces';
  const OTHER = 'https://otel.example.com/v1/traces';

  it.each<[string, string | undefined, 'gzip' | 'none' | undefined, 'gzip' | 'none']>([
    [PHARN, undefined, undefined, 'gzip'],
    ['https://eu.pharn.dev/v1/traces', undefined, undefined, 'gzip'],
    [OTHER, undefined, undefined, 'none'],
    [OTHER, 'gzip', undefined, 'gzip'],
    [OTHER, 'GZIP', undefined, 'gzip'],
    [PHARN, 'none', undefined, 'none'],
    [PHARN, '', undefined, 'gzip'],
    [OTHER, 'none', 'gzip', 'gzip'],
    [OTHER, 'gzip', 'none', 'none'],
    [PHARN, undefined, 'none', 'none'],
  ])('%s with the variable %s and the option %s: %s', (url, variable, option, expected) => {
    vi.stubEnv(VARIABLE, variable);
    const options = option === undefined ? { url } : { url, compression: option };
    expect(resolveOtlpExporterOptions(options).target.compression).toBe(expected);
  });

  it('is not changed by a pharn.dev key: another host still gets plain JSON', () => {
    vi.stubEnv(PHARN_KEY_VARIABLE, ['test', 'key', 'gzip'].join('-'));
    expect(resolveOtlpExporterOptions({ url: OTHER }).target.compression).toBe('none');
  });

  it('ignores a variable it does not know with one warning that does not quote it', () => {
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    vi.stubEnv(VARIABLE, 'zstd-value');
    expect(resolveOtlpExporterOptions({ url: OTHER }).target.compression).toBe('none');
    expect(emitWarning.mock.calls).toEqual([
      [`${VARIABLE} is ignored: it must be 'gzip' or 'none'`],
    ]);
  });

  it('refuses an unknown option and a content-encoding header, quoting neither', () => {
    const unknown = { url: OTHER, compression: 'br' } as unknown as OtlpExporterOptions;
    expect(() => createOtlpTraceExporter(unknown)).toThrow(
      new TypeError("compression must be 'gzip' or 'none'"),
    );
    const headers = { 'Content-Encoding': 'br' };
    expect(() => createOtlpTraceExporter({ url: OTHER, headers })).toThrow(
      new TypeError(
        'OTLP exporter: header content-encoding is reserved; use the compression option',
      ),
    );
  });
});
