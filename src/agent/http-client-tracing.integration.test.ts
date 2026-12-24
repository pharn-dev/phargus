import { channel } from 'node:diagnostics_channel';
import dns, { type LookupAddress, type LookupAllOptions } from 'node:dns';
import { once } from 'node:events';
import { createServer, get, request, type RequestOptions } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { urlToHttpOptions } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentTraceId, runWithTrace } from './context.js';
import { configureClientTracing } from './http-client-tracing.js';
import { disable, drainSpans, enable } from './http-tracing.js';
import type { TraceSpan } from './span-buffer.js';

// CORE-1134: spans of outgoing requests, and the `traceparent` header sent to allowed hosts.

const OWN_HEADER = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** What the called service received. */
type Received = { path: string; traceparent: string[] };

let received: Received[] = [];
let answer: Handler;
let inApp: () => Promise<unknown>;

/** Every `traceparent` header line a request carried, so a duplicate shows. */
function traceparents(req: IncomingMessage): string[] {
  return req.rawHeaders.filter(
    (_value, i, all) => i % 2 === 1 && all[i - 1]?.toLowerCase() === 'traceparent',
  );
}

const onTarget: Handler = (req, res) => {
  received.push({ path: req.url ?? '', traceparent: traceparents(req) });
  answer(req, res);
};
const target = createServer(onTarget);
const target6 = createServer(onTarget);
const app = createServer((_req, res) => {
  inApp().then(
    () => res.end('ok'),
    (error: unknown) => {
      appError = error;
      res.end('failed');
    },
  );
});
let appError: unknown;
let port = 0;
/** 0 where `::1` cannot be listened on. */
let port6 = 0;
let appPort = 0;

/** Listens on a free port of `host`; rejects when the server cannot (`once` does on an `error`). */
async function listen(server: Server, host = '127.0.0.1'): Promise<number> {
  server.listen(0, host);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/** Sends one request with `node:http` and reads the whole response. */
function send(options: RequestOptions, body?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, agent: false, ...options }, (res) => {
      res.on('error', reject);
      res.on('end', () => resolve(res.statusCode ?? 0));
      res.resume();
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function fetchText(url: string, init?: RequestInit): Promise<number> {
  const res = await fetch(url, init);
  await res.text();
  return res.status;
}

/** Runs `fn` in the handler of a request the app received; returns the spans of that request. */
async function inRequest(
  fn: () => Promise<unknown>,
): Promise<{ server: TraceSpan | undefined; clients: TraceSpan[] }> {
  appError = undefined;
  inApp = fn;
  await new Promise<void>((resolve, reject) => {
    get({ host: '127.0.0.1', port: appPort, path: '/app', agent: false }, (res) => {
      res.resume();
      res.on('end', resolve);
    }).on('error', reject);
  });
  if (appError !== undefined) throw appError;
  // The response's finish event can come after the client has read its end.
  await delay(20);
  const { spans } = drainSpans();
  return { server: spans.find((span) => span.path === '/app'), clients: clientsOf(spans) };
}

function clientsOf(spans: TraceSpan[]): TraceSpan[] {
  return spans.filter((span) => span.kind === 'client');
}

/** Both clients of Node.js, by the name a failure shows. */
const CLIENTS: [string, (path: string, headers?: Record<string, string>) => Promise<number>][] = [
  ['http.request', (path, headers = {}) => send({ path, headers })],
  [
    'fetch',
    (path, headers = {}) => fetchText(`http://127.0.0.1:${String(port)}${path}`, { headers }),
  ],
];

const warnings: string[] = [];
function onWarning(warning: Error): void {
  warnings.push(warning.message);
}

beforeAll(async () => {
  port = await listen(target);
  port6 = await listen(target6, '::1').catch(() => 0);
  appPort = await listen(app);
  enable();
  process.on('warning', onWarning);
});

beforeEach(() => {
  received = [];
  answer = (_req, res) => res.end('ok');
  drainSpans();
});

afterEach(() => {
  configureClientTracing({});
  // A handler that failed would have warned instead of throwing into the application.
  expect(warnings.splice(0)).toEqual([]);
});

afterAll(async () => {
  process.off('warning', onWarning);
  disable();
  drainSpans();
  for (const server of [target, target6, app]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe.each(CLIENTS)('outgoing requests with %s', (_name, call) => {
  it('get a span with the status and the time to the response headers, under the request’s span', async () => {
    let finish = (): void => {};
    answer = (_req, res) => {
      setTimeout(() => {
        res.writeHead(201);
        res.write('first');
        finish = () => res.end('last');
      }, 30);
    };
    let atHeaders: TraceSpan[] = [];
    const { server, clients } = await inRequest(async () => {
      const done = call('/created?email=a@b.c');
      // The span is there while the body is still on its way.
      await vi.waitFor(() => {
        atHeaders.push(...clientsOf(drainSpans().spans));
        expect(atHeaders).toHaveLength(1);
      });
      finish();
      expect(await done).toBe(201);
    });
    expect(clients).toEqual([]);
    const [span] = atHeaders;
    atHeaders = [];
    expect(span).toEqual({
      traceId: server?.traceId,
      parentSpanId: server?.spanId,
      spanId: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown,
      kind: 'client',
      name: 'GET',
      method: 'GET',
      path: '',
      statusCode: 201,
      startTimeMs: expect.any(Number) as unknown,
      durationNs: expect.any(Number) as unknown,
    });
    expect(span?.durationNs).toBeGreaterThan(25_000_000);
    expect(span?.startTimeMs).toBeGreaterThanOrEqual(server?.startTimeMs ?? Infinity);
    expect(received).toEqual([{ path: '/created?email=a@b.c', traceparent: [] }]);
  });

  it('record the host and the path without its query when outboundTargets is on', async () => {
    configureClientTracing({ outboundTargets: true });
    const long = `/${'a'.repeat(300)}`;
    const { clients } = await inRequest(async () => {
      await call('/users/7?email=a@b.c');
      await call(long);
    });
    expect(clients.map(({ name, path, host }) => ({ name, path, host }))).toEqual([
      { name: 'GET /users/7', path: '/users/7', host: '127.0.0.1' },
      { name: `GET ${long.slice(0, 256)}`, path: long.slice(0, 256), host: '127.0.0.1' },
    ]);
  });

  it('carry the trace id and the span’s own id to an allowed host', async () => {
    configureClientTracing({ traceparentHosts: '127.0.0.1' });
    const { server, clients } = await inRequest(() => call('/'));
    const [span] = clients;
    expect(span?.parentSpanId).toBe(server?.spanId);
    expect(received[0]?.traceparent).toEqual([
      `00-${String(server?.traceId)}-${String(span?.spanId)}-01`,
    ]);
  });

  it('keep the application’s own traceparent, in any case, and add no second one', async () => {
    configureClientTracing({ traceparentHosts: '*' });
    const { clients } = await inRequest(async () => {
      await call('/', { traceparent: OWN_HEADER });
      await call('/', { TraceParent: OWN_HEADER });
    });
    expect(clients).toHaveLength(2);
    expect(received.map((r) => r.traceparent)).toEqual([[OWN_HEADER], [OWN_HEADER]]);
  });

  it('skip a 103 response and take the final status', async () => {
    answer = (_req, res) => {
      res.writeEarlyHints({ link: '</a.css>; rel=preload' }, () => {
        res.statusCode = 404;
        res.end();
      });
    };
    const { clients } = await inRequest(() => call('/'));
    expect(clients.map((span) => span.statusCode)).toEqual([404]);
  });

  it('get one span with the status when the connection breaks after the headers', async () => {
    answer = (_req, res) => {
      res.writeHead(200, { 'content-length': '10' });
      res.write('half', () => res.destroy());
    };
    const { clients } = await inRequest(() => expect(call('/')).rejects.toThrow());
    expect(clients).toHaveLength(1);
    expect(clients[0]?.statusCode).toBe(200);
    expect(clients[0]?.aborted).toBeUndefined();
  });

  it('get no span and no header outside a trace', async () => {
    configureClientTracing({ traceparentHosts: '*', outboundTargets: true });
    await call('/');
    expect(clientsOf(drainSpans().spans)).toEqual([]);
    expect(received.map((r) => r.traceparent)).toEqual([[]]);
  });

  it('get a span without a parent in runWithTrace, with the same trace id in the header', async () => {
    configureClientTracing({ traceparentHosts: '*' });
    const traceId = await runWithTrace(async () => {
      await call('/');
      return currentTraceId();
    });
    const [span] = clientsOf(drainSpans().spans);
    expect(span?.traceId).toBe(traceId);
    expect(Object.hasOwn(span ?? {}, 'parentSpanId')).toBe(false);
    expect(received[0]?.traceparent).toEqual([`00-${String(traceId)}-${String(span?.spanId)}-01`]);
  });

  it('get no parent when the first is made after the request’s span was written', async () => {
    let late: Promise<number> | undefined;
    const { server } = await inRequest(() => {
      late = delay(60).then(() => call('/late'));
      return Promise.resolve();
    });
    expect(server).toBeDefined();
    await late;
    const [span] = clientsOf(drainSpans().spans);
    expect(span?.traceId).toBe(server?.traceId);
    expect(Object.hasOwn(span ?? {}, 'parentSpanId')).toBe(false);
  });

  it('carry the header only to the hosts named, whatever the port or the case', async () => {
    for (const [hosts, sent] of [
      ['127.0.0.1', true],
      [' api.internal , 127.0.0.1 ', true],
      ['*', true],
      ['api.internal,*', true],
      ['', false],
      [undefined, false],
      ['127.0.0', false],
      ['0.0.1', false],
      ['localhost', false],
    ] as const) {
      received = [];
      configureClientTracing(hosts === undefined ? {} : { traceparentHosts: hosts });
      const { clients } = await inRequest(() => call('/'));
      expect(clients, String(hosts)).toHaveLength(1);
      expect(received[0]?.traceparent.length, String(hosts)).toBe(sent ? 1 : 0);
    }
  });
});

describe('outgoing requests that fail', () => {
  it('get one aborted span with status 0 when the connection is refused', async () => {
    const closed = createServer();
    const closedPort = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    const { server, clients } = await inRequest(async () => {
      await expect(send({ port: closedPort })).rejects.toThrow();
      await expect(fetch(`http://127.0.0.1:${String(closedPort)}/`)).rejects.toThrow();
    });
    expect(clients).toHaveLength(2);
    for (const span of clients) {
      expect(span).toMatchObject({ statusCode: 0, aborted: true, parentSpanId: server?.spanId });
    }
  });

  it('get one aborted span with status 0 when the application gives up', async () => {
    let arrived = (): void => {};
    answer = () => arrived();
    const { clients } = await inRequest(async () => {
      const waiting = request({ host: '127.0.0.1', port, agent: false });
      const failed = once(waiting, 'error');
      arrived = () => waiting.destroy();
      waiting.end();
      await failed;
      const controller = new AbortController();
      arrived = () => controller.abort();
      await expect(
        fetch(`http://127.0.0.1:${String(port)}/`, { signal: controller.signal }),
      ).rejects.toThrow();
    });
    expect(clients.map(({ statusCode, aborted }) => ({ statusCode, aborted }))).toEqual([
      { statusCode: 0, aborted: true },
      { statusCode: 0, aborted: true },
    ]);
  });
});

describe('redirects followed by fetch', () => {
  it('are one span per hop, with the header only on the hop to an allowed host', async () => {
    configureClientTracing({ traceparentHosts: '127.0.0.1', outboundTargets: true });
    answer = (req, res) => {
      if (req.url === '/moved') {
        res.writeHead(302, { location: `http://localhost:${String(port)}/final` });
      }
      res.end();
    };
    const { server, clients } = await inRequest(() =>
      fetchText(`http://127.0.0.1:${String(port)}/moved`),
    );
    expect(clients.map(({ host, path, statusCode }) => [host, path, statusCode])).toEqual([
      ['127.0.0.1', '/moved', 302],
      ['localhost', '/final', 200],
    ]);
    expect(clients.every((span) => span.parentSpanId === server?.spanId)).toBe(true);
    expect(received.map((r) => [r.path, r.traceparent.length])).toEqual([
      ['/moved', 1],
      ['/final', 0],
    ]);
  });
});

describe('the hosts that get the header', () => {
  const { lookup } = dns;
  type Found = (error: Error | null, addresses: LookupAddress[]) => void;

  beforeAll(() => {
    // Every name is this machine, for both clients: nothing here asks a DNS server or leaves it.
    Object.assign(dns, {
      lookup: (name: string, options: LookupAllOptions, found: Found) =>
        lookup(isIP(name) === 0 ? '127.0.0.1' : name, options, found),
    });
  });
  afterAll(() => {
    Object.assign(dns, { lookup });
  });

  /** How many headers each request that `fn` makes carried, with `hosts` listed. */
  async function sent(hosts: string, fn: () => Promise<unknown>): Promise<number[]> {
    configureClientTracing({ traceparentHosts: hosts });
    received = [];
    await inRequest(fn);
    return received.map((r) => r.traceparent.length);
  }

  it.each([
    ['allowed.test', 'allowed.test', [1, 1]],
    ['allowed.test', 'allowed.test.', [0, 0]],
    ['allowed.test.', 'allowed.test', [0, 0]],
    ['allowed.test', 'sub.allowed.test', [0, 0]],
    ['allowed.test', 'allowed.test.evil.test', [0, 0]],
    ['allowed.test', 'notallowed.test', [0, 0]],
    // Another spelling of 127.0.0.1: a URL rewrites it, http.request keeps what the app wrote.
    ['127.0.0.1', '127.1', [0, 1]],
  ])(
    'are matched exactly: %s listed, %s called with http.request and fetch',
    async (hosts, host, counts) => {
      const calls = async (): Promise<void> => {
        await send({ host });
        await fetchText(`http://${host}:${String(port)}/`);
      };
      expect(await sent(hosts, calls)).toEqual(counts);
    },
  );

  it('are not named by the user in a URL or by a Host header', async () => {
    const url = `http://allowed.test:x@other.test:${String(port)}/`;
    const headers = { host: 'allowed.test' };
    const calls = async (): Promise<void> => {
      await send(urlToHttpOptions(new URL(url)));
      await expect(fetch(url)).rejects.toThrow('credentials');
      await send({ host: 'other.test', headers });
      await fetchText(`http://other.test:${String(port)}/`, { headers });
    };
    expect(await sent('allowed.test', calls)).toEqual([0, 0, 0]);
  });

  it('are the one in the path when it is a whole URL, not the proxy it is sent to', async () => {
    const call = (): Promise<number> => send({ path: 'http://allowed.test/users' });
    expect(await sent('127.0.0.1', call)).toEqual([0]);
    expect(await sent('allowed.test', call)).toEqual([1]);
  });

  it('are checked again on a redirect: only the hop to a listed host has the header', async () => {
    answer = (req, res) => {
      if (req.url === '/moved') {
        res.writeHead(302, { location: `http://allowed.test:${String(port)}/final` });
      }
      res.end();
    };
    const call = (): Promise<number> => fetchText(`http://other.test:${String(port)}/moved`);
    expect(await sent('allowed.test', call)).toEqual([0, 1]);
  });

  it('can be an IPv6 address in brackets, the same for both clients', async ({ skip }) => {
    skip(port6 === 0, '::1 cannot be listened on');
    const calls = async (): Promise<void> => {
      await send({ host: '::1', port: port6 });
      await fetchText(`http://[::1]:${String(port6)}/`);
      await send({});
      await fetchText(`http://127.0.0.1:${String(port)}/`);
    };
    expect(await sent('[::1]', calls)).toEqual([1, 1, 0, 0]);
    expect(await sent('127.0.0.1', calls)).toEqual([0, 0, 1, 1]);
  });
});

describe('the targets of outgoing requests', () => {
  it('are all a span records: no query, fragment, credentials, header or body', async () => {
    configureClientTracing({ outboundTargets: true });
    const at = `127.0.0.1:${String(port)}/users/7?q=marker#marker`;
    const init = { method: 'POST', headers: { authorization: 'Bearer marker' } };
    const { server, clients } = await inRequest(async () => {
      await send({ ...urlToHttpOptions(new URL(`http://marker:marker@${at}`)), ...init }, 'marker');
      await fetchText(`http://${at}`, { ...init, body: 'marker' });
    });
    expect(received.map((r) => r.path)).toEqual(['/users/7?q=marker', '/users/7?q=marker']);
    const span = {
      traceId: server?.traceId,
      parentSpanId: server?.spanId,
      spanId: expect.stringMatching(/^[0-9a-f]{16}$/) as unknown,
      kind: 'client',
      name: 'POST /users/7',
      method: 'POST',
      path: '/users/7',
      host: '127.0.0.1',
      statusCode: 200,
      startTimeMs: expect.any(Number) as unknown,
      durationNs: expect.any(Number) as unknown,
    };
    expect(clients).toEqual([span, span]);
    expect(JSON.stringify(clients)).not.toContain('marker');
  });
});

describe('http.request options that leave no room for the header', () => {
  it('get a span and are sent as they are: headers given as an array, and expect: 100-continue', async () => {
    configureClientTracing({ traceparentHosts: '*' });
    const { clients } = await inRequest(async () => {
      await send({ path: '/array', headers: ['Host', 'x', 'X-Own', '1'] });
      await send({ path: '/expect', headers: { expect: '100-continue' } });
    });
    expect(clients.map((span) => span.statusCode)).toEqual([200, 200]);
    expect(received.map((r) => [r.path, r.traceparent])).toEqual([
      ['/array', []],
      ['/expect', []],
    ]);
  });

  it('record the host in a path that is a whole URL, as in a request to a proxy, and no path', async () => {
    configureClientTracing({ outboundTargets: true });
    const { clients } = await inRequest(() =>
      send({ path: 'http://user:secret@api.internal/users' }),
    );
    expect(clients[0]).toMatchObject({ name: 'GET', path: '', host: 'api.internal' });
  });

  it('match a host written in another case', async () => {
    configureClientTracing({ traceparentHosts: 'LocalHost' });
    await inRequest(async () => {
      await send({ host: 'LOCALHOST' });
      await fetchText(`http://LOCALHOST:${String(port)}/`);
    });
    expect(received.map((r) => r.traceparent.length)).toEqual([1, 1]);
  });
});

/** What the client behind `fetch` publishes, for shapes a test cannot make it send on demand. */
describe('requests published on the undici channels', () => {
  const created = channel('undici:request:create');
  const headers = channel('undici:request:headers');
  const failed = channel('undici:request:error');

  type Published = {
    method: string;
    origin: unknown;
    path: string;
    headers: unknown;
    addHeader(name: string, value: string): void;
  };

  function published(overrides: Partial<Published> = {}): Published & { added: string[] } {
    const added: string[] = [];
    return {
      added,
      method: 'GET',
      origin: 'http://api.internal:8080',
      path: '/users?x=1',
      headers: [],
      addHeader: (name, value) => added.push(name, value),
      ...overrides,
    };
  }

  function clients(fn: () => void): TraceSpan[] {
    runWithTrace(fn);
    return clientsOf(drainSpans().spans);
  }

  it('get one span when the error is published twice, or after the headers', () => {
    const twice = published();
    const late = published();
    const spans = clients(() => {
      created.publish({ request: twice });
      failed.publish({ request: twice, error: new Error('a') });
      failed.publish({ request: twice, error: new Error('b') });
      created.publish({ request: late });
      headers.publish({ request: late, response: { statusCode: 200 } });
      failed.publish({ request: late, error: new Error('c') });
    });
    expect(spans.map(({ statusCode, aborted }) => [statusCode, aborted])).toEqual([
      [0, true],
      [200, undefined],
    ]);
  });

  it('get no header when theirs are not a list, or already name one in any case', () => {
    configureClientTracing({ traceparentHosts: '*' });
    const text = published({ headers: 'a: b\r\n' });
    const own = published({ headers: ['x', 'traceparent', 'TRACEPARENT', OWN_HEADER] });
    const value = published({ headers: ['x', 'traceparent'] });
    clients(() => {
      for (const request of [text, own, value]) created.publish({ request });
    });
    expect([text.added.length, own.added.length, value.added.length]).toEqual([0, 0, 2]);
  });

  it('name the host of the origin, a URL object too, and no path for CONNECT', () => {
    configureClientTracing({ outboundTargets: true });
    const spans = clients(() => {
      for (const request of [
        published({ origin: new URL('http://user:secret@api.internal:8080') }),
        published({ origin: 'http://[::1]:8080' }),
        published({ method: 'CONNECT', path: 'db.internal:5432' }),
      ]) {
        created.publish({ request });
        headers.publish({ request, response: { statusCode: 200 } });
      }
    });
    expect(spans.map(({ name, host }) => [name, host])).toEqual([
      ['GET /users', 'api.internal'],
      ['GET /users', '::1'],
      ['CONNECT', 'api.internal'],
    ]);
  });

  it('get the header for the host in a path that is a whole URL, not for the proxy', () => {
    const added = (hosts: string): number => {
      configureClientTracing({ traceparentHosts: hosts });
      const request = published({ path: 'http://target.test/users' });
      clients(() => created.publish({ request }));
      return request.added.length;
    };
    expect([added('api.internal'), added('target.test'), added('*')]).toEqual([0, 2, 2]);
  });

  it('take a URL that does not parse as no host: a span, and no header for a named host', () => {
    configureClientTracing({ traceparentHosts: 'api.internal', outboundTargets: true });
    const origin = published({ origin: 'not a url' });
    const path = published({ path: 'http://' });
    const spans = clients(() => {
      for (const request of [origin, path]) {
        created.publish({ request });
        headers.publish({ request, response: { statusCode: 200 } });
      }
    });
    expect([origin.added.length, path.added.length]).toEqual([0, 0]);
    expect(spans.map(({ name, host }) => [name, host])).toEqual([
      ['GET /users', undefined],
      ['GET', undefined],
    ]);
  });

  it('never throw into the application: a failure is one process warning', async () => {
    configureClientTracing({ traceparentHosts: '*' });
    const broken = published({
      addHeader: () => {
        throw new Error('frozen');
      },
    });
    const spans = clients(() => {
      created.publish({ request: broken });
      created.publish(undefined);
      headers.publish({ request: published(), response: null });
      failed.publish({});
      headers.publish({ request: broken, response: { statusCode: 200 } });
    });
    expect(spans).toHaveLength(1);
    await vi.waitFor(() => expect(warnings).toHaveLength(1));
    expect(warnings.splice(0)).toEqual(['http tracing handler failed: frozen']);
  });
});
