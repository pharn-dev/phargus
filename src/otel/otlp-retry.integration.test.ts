import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { AggregatedWindow, SpanRecord } from '../collector/index.js';
import { createOtlpMetricsExporter, createOtlpTraceExporter } from './otlp-exporter.js';

type Handler = (n: number, request: IncomingMessage, response: ServerResponse) => void;
type Started = {
  url: string;
  times: number[];
  requests: () => number;
  stop: () => Promise<void>;
};

async function listen(handler: Handler): Promise<Started> {
  const times: number[] = [];
  const server: Server = createServer((request, response) => {
    times.push(Date.now());
    request.resume();
    handler(times.length, request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/v1/secret-path-segment`,
    times,
    requests: () => times.length,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const span: SpanRecord = {
  type: 'span',
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  name: 'GET /users',
  method: 'GET',
  path: '/users',
  statusCode: 200,
  startTimeMs: 1700000000000,
  durationNs: 1000,
};

function makeWindow(): AggregatedWindow {
  return {
    start: 0,
    end: 1000,
    count: 1,
    late: 0,
    eventLoop: { max: 1, p99: 1, mean: 1 },
    memory: { heapUsedLast: 1, heapUsedMax: 1, rssLast: 1, rssMax: 1 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
    dropped: { samples: 0, spans: 0 },
  };
}

function ok(response: ServerResponse, body = '{}'): void {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(body);
}

function tracer(url: string, extra: Record<string, unknown> = {}) {
  const errors: Error[] = [];
  const exporter = createOtlpTraceExporter({
    url,
    flushIntervalMs: 10,
    backoffMs: 5,
    onError: (error) => errors.push(error),
    ...extra,
  });
  return { exporter, errors };
}

describe('OTLP retry (CORE-602)', () => {
  it('sends a batch again after a 503 and counts it once', async () => {
    const server = await listen((n, _req, res) => {
      if (n === 1) res.writeHead(503).end();
      else ok(res);
    });
    try {
      const { exporter, errors } = tracer(server.url);
      exporter.export([span, span, span, span, span]);
      await exporter.flush();
      expect(server.requests()).toBe(2);
      expect(exporter.exportedItems).toBe(5);
      expect(exporter.failedItems).toBe(0);
      expect(exporter.failedBatches).toBe(0);
      expect(errors).toHaveLength(0);
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('retries a network error', async () => {
    const server = await listen((n, req, res) => {
      if (n === 1) req.socket.destroy();
      else ok(res);
    });
    try {
      const { exporter, errors } = tracer(server.url);
      exporter.export(span);
      await exporter.flush();
      expect(server.requests()).toBe(2);
      expect(exporter.exportedItems).toBe(1);
      expect(errors).toHaveLength(0);
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('retries a timeout', async () => {
    const server = await listen((n, _req, res) => {
      if (n === 1) return; // never answers
      ok(res);
    });
    try {
      const { exporter, errors } = tracer(server.url, { timeoutMs: 150 });
      exporter.export(span);
      await exporter.flush();
      expect(server.requests()).toBe(2);
      expect(exporter.exportedItems).toBe(1);
      expect(errors).toHaveLength(0);
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('sends retries + 1 requests to a server that always answers 503, and reports once', async () => {
    const server = await listen((_n, _req, res) => {
      res.writeHead(503, { 'x-secret': 'header-value-must-not-leak' }).end('server-message-leak');
    });
    try {
      const { exporter, errors } = tracer(server.url, { retries: 3 });
      exporter.export([span, span]);
      await exporter.flush();
      expect(server.requests()).toBe(4);
      expect(exporter.failedBatches).toBe(1);
      expect(exporter.failedItems).toBe(2);
      expect(exporter.exportedItems).toBe(0);
      expect(errors).toHaveLength(1);
      const message = errors[0]?.message ?? '';
      expect(message).toContain('status 503');
      expect(message).toContain('after 4 attempts');
      for (const leak of ['secret-path-segment', 'header-value-must-not-leak', 'server-message']) {
        expect(message).not.toContain(leak);
      }
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('sends once with retries: 0', async () => {
    const server = await listen((_n, _req, res) => res.writeHead(503).end());
    try {
      const { exporter, errors } = tracer(server.url, { retries: 0 });
      exporter.export(span);
      await exporter.flush();
      expect(server.requests()).toBe(1);
      expect(exporter.failedItems).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).not.toContain('attempts');
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('waits for Retry-After before the second request', async () => {
    const server = await listen((n, _req, res) => {
      if (n === 1) res.writeHead(503, { 'retry-after': '1' }).end();
      else ok(res);
    });
    try {
      const { exporter } = tracer(server.url);
      exporter.export(span);
      await exporter.flush();
      expect(server.requests()).toBe(2);
      expect((server.times[1] ?? 0) - (server.times[0] ?? 0)).toBeGreaterThanOrEqual(990);
      expect(exporter.exportedItems).toBe(1);
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('fails the batch at once when Retry-After is longer than timeoutMs', async () => {
    const server = await listen((_n, _req, res) => {
      res.writeHead(503, { 'retry-after': '3600' }).end();
    });
    try {
      const { exporter, errors } = tracer(server.url);
      exporter.export(span);
      await exporter.flush();
      expect(server.requests()).toBe(1);
      expect(exporter.failedItems).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).not.toContain('3600');
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it.each([400, 404, 500, 302])('does not retry a %i', async (status) => {
    const server = await listen((_n, _req, res) => {
      res.writeHead(status, { location: 'http://127.0.0.1:1/' }).end();
    });
    try {
      const { exporter, errors } = tracer(server.url);
      exporter.export(span);
      await exporter.flush();
      expect(server.requests()).toBe(1);
      expect(exporter.failedItems).toBe(1);
      expect(errors).toHaveLength(1);
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('keeps the queue bounded while a batch waits for its retry, and counts the drops', async () => {
    const server = await listen((n, _req, res) => {
      if (n === 1) res.writeHead(503, { 'retry-after': '1' }).end();
      else ok(res);
    });
    try {
      const { exporter } = tracer(server.url, { maxQueueSize: 3, maxBatchSize: 3 });
      exporter.export([span, span, span]);
      await until(() => server.requests() === 1);
      for (let i = 0; i < 10; i += 1) exporter.export(span);
      expect(exporter.droppedItems).toBe(7);
      await exporter.flush();
      // The batch in flight (3) and the 3 newest pending items, nothing else.
      expect(exporter.exportedItems).toBe(6);
      expect(server.requests()).toBe(3);
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('close() during a backoff returns within closeTimeoutMs', async () => {
    const server = await listen((_n, _req, res) => res.writeHead(503).end());
    try {
      const { exporter, errors } = tracer(server.url, { backoffMs: 60_000, closeTimeoutMs: 400 });
      exporter.export(span);
      await until(() => server.requests() === 1);
      const started = Date.now();
      await exporter.close();
      expect(Date.now() - started).toBeLessThan(800);
      expect(server.requests()).toBe(1);
      expect(exporter.failedItems).toBe(1);
      expect(errors).toHaveLength(1);
    } finally {
      await server.stop();
    }
  });

  it.each([
    ['a number', 3],
    ['a decimal string', '3'],
  ])('counts a partialSuccess with rejectedSpans as %s, once', async (_label, rejected) => {
    const server = await listen((_n, _req, res) => {
      ok(
        res,
        JSON.stringify({ partialSuccess: { rejectedSpans: rejected, errorMessage: 'LEAK' } }),
      );
    });
    try {
      const { exporter, errors } = tracer(server.url);
      exporter.export([span, span, span, span, span]);
      await exporter.flush();
      expect(server.requests()).toBe(1);
      expect(exporter.exportedItems).toBe(0);
      expect(exporter.failedItems).toBe(0);
      expect(exporter.partialBatches).toBe(1);
      expect(exporter.rejectedItems).toBe(3);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.message).toContain('rejected 3');
      expect(errors[0]?.message).not.toContain('LEAK');
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('reads rejectedDataPoints for metrics', async () => {
    const server = await listen((_n, _req, res) => {
      ok(res, JSON.stringify({ partialSuccess: { rejectedDataPoints: '7' } }));
    });
    try {
      const errors: Error[] = [];
      const exporter = createOtlpMetricsExporter({
        url: server.url,
        flushIntervalMs: 10,
        onError: (error) => errors.push(error),
      });
      exporter.export(makeWindow());
      await exporter.flush();
      expect(server.requests()).toBe(1);
      expect(exporter.partialBatches).toBe(1);
      expect(exporter.rejectedItems).toBe(7);
      expect(exporter.exportedItems).toBe(0);
      expect(errors).toHaveLength(1);
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it.each([
    '{}',
    '{"partialSuccess":{}}',
    '{"partialSuccess":{"rejectedSpans":0}}',
    'not json',
    '',
  ])('counts a 2xx with body %j as a full success', async (body) => {
    const server = await listen((_n, _req, res) => ok(res, body));
    try {
      const { exporter, errors } = tracer(server.url);
      exporter.export(span);
      await exporter.flush();
      expect(exporter.exportedItems).toBe(1);
      expect(exporter.partialBatches).toBe(0);
      expect(errors).toHaveLength(0);
      await exporter.close();
    } finally {
      await server.stop();
    }
  });

  it('validates retries and backoffMs', () => {
    const url = 'http://127.0.0.1:1/';
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(() => createOtlpTraceExporter({ url, retries: bad })).toThrow(RangeError);
      expect(() => createOtlpTraceExporter({ url, backoffMs: bad })).toThrow(RangeError);
    }
    expect(() => createOtlpTraceExporter({ url, retries: 0, backoffMs: 0 })).not.toThrow();
  });
});
