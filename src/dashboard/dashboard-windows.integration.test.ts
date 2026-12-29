import { mkdir, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect, type Socket } from 'node:net';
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
const openSockets: Socket[] = [];

afterEach(async () => {
  for (const socket of openSockets.splice(0)) {
    socket.destroy();
  }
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
  const path = join(tempDir('pharn-node-diagnostics-dashboard-windows-'), 'windows.ndjson');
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

/** Logs in with the token; the `Cookie` header value of the session. */
async function sessionCookie(port: number): Promise<string> {
  const login = await send(port, '/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: TOKEN }),
  });
  return login.headers['set-cookie']?.[0]?.split(';')[0] ?? '';
}

function startsOf(result: Result): number[] {
  const { windows } = JSON.parse(result.body) as { windows: AggregatedWindow[] };
  return windows.map((w) => w.start);
}

/** Sends one GET per path at once over a new connection, and never reads an answer. */
function openSocket(port: number, ...paths: string[]): Socket {
  const socket = connect({ host: '127.0.0.1', port });
  openSockets.push(socket);
  socket.on('error', () => {
    // The connection is cut on purpose, by the test or by the server.
  });
  socket.write(
    paths.map((path) => `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`).join(''),
  );
  return socket;
}

/**
 * Holds every readBefore of the collector until `release` is called or its signal aborts, as the
 * real one does. The signal also aborts once an answer is finished, so `aborted` counts stopped
 * reads only while a read is held.
 */
function holdReads(
  collector: Collector,
  window: AggregatedWindow = makeWindow(1000),
): { calls: () => number; aborted: () => number; release: () => void } {
  const { persistence } = collector;
  if (persistence === undefined) {
    throw new Error('the collector does not persist');
  }
  const releases: (() => void)[] = [];
  let aborted = 0;
  const spy = vi.spyOn(persistence, 'readBefore').mockImplementation(
    (_before, _limit, signal) =>
      new Promise((resolve, reject) => {
        releases.push(() => resolve([window]));
        signal?.addEventListener('abort', () => {
          aborted += 1;
          reject(signal.reason as Error);
        });
      }),
  );
  return {
    calls: () => spy.mock.calls.length,
    aborted: () => aborted,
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
    // A no-cors request carries no Origin.
    const crossSite = await send(server.port, path, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.status).toBe(403);
    expect(reads.calls()).toBe(0);
  });

  it('refuses a same-site request from another origin, even with the session cookie', async () => {
    const { server, collector } = await start(2, TOKEN);
    const reads = holdReads(collector);
    const cookie = await sessionCookie(server.port);
    const sameSite = await send(server.port, '/windows?before=5000', {
      headers: { cookie, 'sec-fetch-site': 'same-site' },
    });
    expect(sameSite.status).toBe(403);
    expect(reads.calls()).toBe(0);
  });

  it('with a token takes the Bearer header or the session cookie, and nothing else', async () => {
    const { server } = await start(2, TOKEN);
    const path = '/windows?before=5000';
    expect((await send(server.port, path)).status).toBe(401);
    expect((await send(server.port, `${path}&token=${TOKEN}`)).status).toBe(401);
    const bearer = await send(server.port, path, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(bearer.status).toBe(200);
    const cookie = await sessionCookie(server.port);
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

  it('reports the first of a run of failed reads, answers 500 without the path, and recovers', async () => {
    const { server, path, errors } = await start(1);
    // One more than the limit on unfinished answers: failed and finished answers free their place.
    const five = async (): Promise<Result[]> => {
      const results: Result[] = [];
      for (let i = 0; i < 5; i += 1) {
        results.push(await send(server.port, '/windows?before=5000'));
      }
      return results;
    };
    const codes = (): unknown[] => errors.map((error) => (error as NodeJS.ErrnoException).code);
    await rm(path);
    await mkdir(path);
    for (const failed of await five()) {
      expect(failed.status).toBe(500);
      expect(failed.body).toBe('could not read the persisted windows\n');
    }
    expect(codes()).toEqual(['EISDIR']);

    await rm(path, { recursive: true });
    for (const next of await five()) {
      expect(next.status).toBe(200);
      expect(startsOf(next)).toEqual([]);
    }
    expect(errors).toHaveLength(1);

    await mkdir(path);
    expect((await five()).map((result) => result.status)).toEqual(Array(5).fill(500));
    expect(codes(), 'a new run of failures').toEqual(['EISDIR', 'EISDIR']);
  });

  it('a client that leaves stops its read, which is not an error', async () => {
    const { server, collector, errors } = await start(1);
    const reads = holdReads(collector);
    const socket = openSocket(server.port, '/windows?before=5000');
    await waitFor(() => reads.calls() === 1, 5_000, 'the read');
    expect(reads.aborted()).toBe(0);
    socket.destroy();
    await waitFor(() => reads.aborted() === 1, 5_000, 'the read to stop');

    // The first read was never released: stopping it freed the one read that may run.
    const next = send(server.port, '/windows?before=5000');
    await waitFor(() => reads.calls() === 2, 5_000, 'the next read');
    reads.release();
    expect((await next).status).toBe(200);
    expect(errors).toEqual([]);
  });

  it('closing the server stops a running read', async () => {
    const { server, collector, errors } = await start(1);
    const reads = holdReads(collector);
    openSocket(server.port, '/windows?before=5000');
    await waitFor(() => reads.calls() === 1, 5_000, 'the read');
    await server.close();
    await waitFor(() => reads.aborted() === 1, 5_000, 'the read to stop');
    expect(errors).toEqual([]);
  });

  it('holds at most 4 unfinished answers and frees a place when a connection closes', async () => {
    const { server, collector, errors } = await start(1);
    const reads = holdReads(collector);
    const sockets: Socket[] = [];
    for (let i = 1; i <= 4; i += 1) {
      // The answer waits behind an event stream that never ends, so it can never be sent.
      sockets.push(openSocket(server.port, '/events', '/windows?before=5000'));
      await waitFor(() => reads.calls() === i, 5_000, `read ${i}`);
      reads.release();
    }
    const refused = await send(server.port, '/windows?before=5000');
    expect(refused.status).toBe(503);
    expect(refused.body).toBe('too many unfinished answers\n');
    expect(reads.calls()).toBe(4);

    sockets[0]?.destroy();
    await waitFor(() => server.clientCount === 3, 5_000, 'the connection to close');
    const next = send(server.port, '/windows?before=5000');
    await waitFor(() => reads.calls() === 5, 5_000, 'the next read');
    reads.release();
    expect((await next).status).toBe(200);
    expect(errors).toEqual([]);
  });

  it('leaves the errors out', async () => {
    const { server, collector } = await start(1);
    const reads = holdReads(collector, {
      ...makeWindow(1000),
      errors: { count: 1, items: [] },
    });
    const result = send(server.port, '/windows?before=5000');
    await waitFor(() => reads.calls() === 1, 5_000, 'the read');
    reads.release();
    expect(JSON.parse((await result).body)).toEqual({ windows: [makeWindow(1000)] });
  });

  it('leaves the routes out', async () => {
    const { server, collector } = await start(1);
    const reads = holdReads(collector, {
      ...makeWindow(1000),
      routes: { dropped: 0, items: [{ route: '/a', count: 1, medianNs: 1 }] },
    });
    const result = send(server.port, '/windows?before=5000');
    await waitFor(() => reads.calls() === 1, 5_000, 'the read');
    reads.release();
    expect(JSON.parse((await result).body)).toEqual({ windows: [makeWindow(1000)] });
  });
});
