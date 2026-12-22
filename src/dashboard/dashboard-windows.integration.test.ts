import { mkdir, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, tempDir, waitFor } from '../../test/support.js';
import { createCollector, type AggregatedWindow, type Collector } from '../collector/index.js';
import { createDashboardServer, type DashboardServer } from './index.js';

// GET /windows?before=<ms>: older persisted windows, behind the same gates as /events.

const TOKEN = 'tok-9f2c-Very-Secret-Value';

type Result = { status: number; headers: IncomingHttpHeaders; body: string };
type Setup = { server: DashboardServer; collector: Collector; path: string; errors: Error[] };

const servers: DashboardServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await server.close();
  }
});
afterAll(cleanup);

function makeWindow(start: number): AggregatedWindow {
  return {
    start,
    end: start + 1000,
    count: 1,
    late: 0,
    eventLoop: { max: 3, p99: 2, mean: 1 },
    memory: { heapUsedLast: 1, heapUsedMax: 2, rssLast: 3, rssMax: 4 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
    dropped: { samples: 0, spans: 0 },
  };
}

/** A dashboard over a collector whose persisted file holds `count` windows, one per second. */
async function start(count: number, token?: string): Promise<Setup> {
  const path = join(tempDir('phargus-dashboard-windows-'), 'windows.ndjson');
  await writeFile(
    path,
    Array.from({ length: count }, (_, i) => `${JSON.stringify(makeWindow(i * 1000))}\n`).join(''),
  );
  const collector = createCollector({
    windowMs: 1000,
    capacity: 10,
    persist: { path, maxBytes: 1_000_000 },
  });
  const errors: Error[] = [];
  const server = await createDashboardServer({
    collector,
    host: '127.0.0.1',
    port: 0,
    onError: (error) => errors.push(error),
    ...(token === undefined ? {} : { token }),
  });
  servers.push(server);
  return { server, collector, path, errors };
}

function send(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Result> {
  const { method = 'GET', headers = {}, body } = options;
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
    req.setTimeout(5_000, () => req.destroy(new Error(`timed out: ${method} ${path}`)));
    req.end(body);
  });
}

function startsOf(result: Result): number[] {
  const { windows } = JSON.parse(result.body) as { windows: AggregatedWindow[] };
  return windows.map((w) => w.start);
}

/** Holds every readBefore of the collector until `release` is called. */
function holdReads(collector: Collector): { calls: () => number; release: () => void } {
  const { persistence } = collector;
  if (persistence === undefined) {
    throw new Error('the collector does not persist');
  }
  const releases: (() => void)[] = [];
  const spy = vi.spyOn(persistence, 'readBefore').mockImplementation(
    () =>
      new Promise((resolve) => {
        releases.push(() => resolve([makeWindow(1000)]));
      }),
  );
  return {
    calls: () => spy.mock.calls.length,
    release: () => releases.splice(0).forEach((release) => release()),
  };
}

describe('dashboard GET /windows', () => {
  it('answers the newest 300 windows before the given time, in file order, uncached', async () => {
    const { server } = await start(400);
    const result = await send(server.port, '/windows?before=350000');
    expect(result.status).toBe(200);
    expect(startsOf(result)).toEqual(Array.from({ length: 300 }, (_, i) => (i + 50) * 1000));
    expect(result.headers).toMatchObject({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
    });
    expect(result.headers['content-security-policy']).toContain("default-src 'none'");
    expect(result.headers['access-control-allow-origin']).toBeUndefined();
    expect(startsOf(await send(server.port, '/windows?before=2000'))).toEqual([0, 1000]);
    expect(startsOf(await send(server.port, '/windows?before=0'))).toEqual([]);
  });

  it('refuses a foreign Host and a foreign Origin without reading the file', async () => {
    const { server, collector } = await start(2);
    const reads = holdReads(collector);
    const path = '/windows?before=5000';
    const foreignHost = await send(server.port, path, { headers: { host: 'evil.example.com' } });
    expect(foreignHost.status).toBe(421);
    const foreignOrigin = await send(server.port, path, {
      headers: { origin: 'http://evil.example.com' },
    });
    expect(foreignOrigin.status).toBe(403);
    expect(reads.calls()).toBe(0);
  });

  it('with a token takes the Bearer header or the session cookie, and nothing else', async () => {
    const { server } = await start(2, TOKEN);
    const path = '/windows?before=5000';
    expect((await send(server.port, path)).status).toBe(401);
    expect((await send(server.port, `${path}&token=${TOKEN}`)).status).toBe(401);
    const bearer = await send(server.port, path, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(bearer.status).toBe(200);
    const login = await send(server.port, '/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: TOKEN }),
    });
    const cookie = login.headers['set-cookie']?.[0]?.split(';')[0] ?? '';
    const withCookie = await send(server.port, path, { headers: { cookie } });
    expect(withCookie.status).toBe(200);
    expect(startsOf(withCookie)).toEqual([0, 1000]);
  });

  it('exists, with its button, only when the collector persists windows', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    const plainServer = await createDashboardServer({ collector, host: '127.0.0.1', port: 0 });
    servers.push(plainServer);
    expect((await send(plainServer.port, '/windows?before=5000')).status).toBe(404);
    expect((await send(plainServer.port, '/')).body).not.toContain('load-older');

    const { server } = await start(1);
    expect((await send(server.port, '/')).body).toContain('id="load-older"');
  });

  it('answers 400 to a bad time and 405 to another method', async () => {
    const { server, errors } = await start(1);
    for (const query of [
      '',
      '?before=',
      '?before=-1',
      '?before=1.5',
      '?before=abc',
      '?before=1e3',
      '?before=9999999999999999',
      '?before=12345678901234567890',
    ]) {
      expect((await send(server.port, `/windows${query}`)).status, query).toBe(400);
    }
    const post = await send(server.port, '/windows?before=5000', { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.allow).toBe('GET');
    expect(errors).toEqual([]);
  });

  it('runs one read at a time', async () => {
    const { server, collector } = await start(1);
    const reads = holdReads(collector);
    const first = send(server.port, '/windows?before=5000');
    await waitFor(() => reads.calls() === 1, 5_000, 'the first read');
    expect((await send(server.port, '/windows?before=5000')).status).toBe(503);
    expect(reads.calls()).toBe(1);
    reads.release();
    expect((await first).status).toBe(200);

    const next = send(server.port, '/windows?before=5000');
    await waitFor(() => reads.calls() === 2, 5_000, 'the next read');
    reads.release();
    expect((await next).status).toBe(200);
  });

  it('a failed read is reported once, answered 500 without the path, and does not block the next', async () => {
    const { server, path, errors } = await start(1);
    await rm(path);
    await mkdir(path);
    const failed = await send(server.port, '/windows?before=5000');
    expect(failed.status).toBe(500);
    expect(failed.body).toBe('could not read the persisted windows\n');
    expect(errors.map((error) => (error as NodeJS.ErrnoException).code)).toEqual(['EISDIR']);

    await rm(path, { recursive: true });
    const next = await send(server.port, '/windows?before=5000');
    expect(next.status).toBe(200);
    expect(startsOf(next)).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it('a client that leaves during the read is not an error', async () => {
    const { server, collector, errors } = await start(1);
    const reads = holdReads(collector);
    const req = request({
      host: '127.0.0.1',
      port: server.port,
      path: '/windows?before=5000',
      agent: false,
    });
    req.on('error', () => {
      // The request is destroyed on purpose.
    });
    req.end();
    await waitFor(() => reads.calls() === 1, 5_000, 'the read');
    const closed = new Promise((resolve) => req.once('close', resolve));
    req.destroy();
    await closed;
    // One round trip, so the server has had a turn to see the connection close.
    expect((await send(server.port, '/')).status).toBe(200);
    reads.release();

    const next = send(server.port, '/windows?before=5000');
    await waitFor(() => reads.calls() === 2, 5_000, 'the next read');
    reads.release();
    expect((await next).status).toBe(200);
    expect(errors).toEqual([]);
  });
});
