import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliEnv, repoRoot, sleep, waitFor } from '../../test/support.js';
import { startIntake, schemaErrors, type Intake } from './fixtures/intake.js';
import { DEFAULT_PAUSE_MS } from './in-process.js';
import { reportNextError, type NextErrorReporterOptions } from './next.js';
import type { PharnPayload } from './payload.js';

// CORE-548: a Next.js error reported from `onRequestError` inside the app's own process, as on a
// serverless function: a request at once for each new error, never awaited by the hook, handed to
// the platform's `waitUntil` when there is one, the commit from VERCEL_GIT_COMMIT_SHA, and nothing
// sent without a key or from a preview deployment without its own key. Repeats of an error, the
// in-flight limit and failed sends are in `error-bursts.integration.test.ts`.

/** Test values, not credentials: built so no secret scanner reads them as ones. */
const KEY = ['test', 'key', 'next'].join('-');
const PREVIEW_KEY = ['test', 'key', 'preview'].join('-');
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
/** Where the built app lives on the function, as `process.cwd()` reports it there. */
const ROOT = '/var/task';
const CHUNK = '.next/server/chunks/ssr/[root-of-the-server]__00dwdzktw1can._.js';
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');

/** What the reporter keeps per process: each test starts without it. */
const SHARED_STATE = Symbol.for('pharn-node-diagnostics.pharn.inProcess');

type ContextGlobal = { [REQUEST_CONTEXT]?: unknown; [SHARED_STATE]?: unknown };

/** The error a Server Component render throws, as Next passes it: the original, with a `digest`. */
function serverComponentError(): Error {
  const error = new Error('card 4242 declined for user@example.com');
  error.stack = [
    'Error: card 4242 declined for user@example.com',
    `    at b (${ROOT}/${CHUNK}:1:1598)`,
    `    at Page (${ROOT}/node_modules/next/dist/server/app-render/app-render.js:12:34)`,
    '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)',
  ].join('\n');
  Object.assign(error, { digest: '2401234567' });
  return error;
}

/** The error a route handler throws. Another `column` makes it another error, not a repeat. */
function routeHandlerError(column = 220): TypeError {
  const error = new TypeError('secret token abc');
  error.stack = [
    'TypeError: secret token abc',
    `    at GET (${ROOT}/.next/server/app/api/boom/route.js:1:${String(column)})`,
  ].join('\n');
  return error;
}

const RENDER_REQUEST = { path: '/boom?user=42', method: 'GET', headers: { cookie: 'sid=1' } };
const RENDER_CONTEXT = {
  routerKind: 'App Router',
  routePath: '/boom',
  routeType: 'render',
  renderSource: 'react-server-components',
};
const ROUTE_REQUEST = { path: '/api/boom', method: 'GET', headers: {} };
const ROUTE_CONTEXT = { routerKind: 'App Router', routePath: '/api/boom', routeType: 'route' };

let intake: Intake;
let warnings: Error[];

function options(extra: NextErrorReporterOptions = {}): NextErrorReporterOptions {
  return {
    env: {
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
      VERCEL_ENV: 'production',
      VERCEL_GIT_COMMIT_SHA: COMMIT,
    },
    root: ROOT,
    onError: (error) => warnings.push(error),
    ...extra,
  };
}

function bodies(): PharnPayload[] {
  return intake.requests.map((request) => JSON.parse(request.body) as PharnPayload);
}

beforeEach(async () => {
  intake = await startIntake();
  warnings = [];
  delete (globalThis as ContextGlobal)[SHARED_STATE];
});
afterEach(async () => {
  delete (globalThis as ContextGlobal)[REQUEST_CONTEXT];
  delete (globalThis as ContextGlobal)[SHARED_STATE];
  vi.restoreAllMocks();
  await intake.close();
});

describe('reportNextError', () => {
  it('a Server Component error and a route handler error each reach the receiver once, with the commit from VERCEL_GIT_COMMIT_SHA', async () => {
    expect(
      reportNextError(serverComponentError(), RENDER_REQUEST, RENDER_CONTEXT, options()) ===
        undefined,
    ).toBe(true);
    reportNextError(routeHandlerError(), ROUTE_REQUEST, ROUTE_CONTEXT, options());

    await waitFor(
      () => intake.requests.length >= 2,
      10_000,
      () => 'two requests',
    );
    await sleep(200);
    expect(intake.requests).toHaveLength(2);
    for (const request of intake.requests) {
      expect(request.method).toBe('POST');
      expect(request.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(schemaErrors(JSON.parse(request.body))).toEqual([]);
    }
    const groups = bodies().map((body) => body.groups);
    expect(groups.map((g) => g.length)).toEqual([1, 1]);
    const render = groups.flat().find((g) => g.class === 'Error');
    const route = groups.flat().find((g) => g.class === 'TypeError');
    expect(render).toMatchObject({ origin: 'handled', commit: COMMIT, count: 1 });
    expect(route).toMatchObject({ origin: 'handled', commit: COMMIT, count: 1 });
    expect(render?.firstSeen).toBe(render?.lastSeen);
  });

  it('sends a frame with no map next to its chunk at its built position: an app chunk in-app and unmapped, a dependency and Node by name only', async () => {
    reportNextError(serverComponentError(), RENDER_REQUEST, RENDER_CONTEXT, options());
    await waitFor(
      () => intake.requests.length === 1,
      10_000,
      () => 'one request',
    );
    expect(bodies()[0]?.groups[0]?.frames).toEqual([
      { inApp: true, path: CHUNK, line: 1, column: 1598, function: 'b', unmapped: true },
      { inApp: false, function: 'Page' },
      { inApp: false, function: 'process.processTicksAndRejections' },
    ]);
  });

  it('maps a frame whose chunk has its .map next to it to the source path and line, and leaves the others unmapped (CORE-550)', async () => {
    // The analyzer's fixture: a Turbopack-shaped chunk with its map, and the same chunk without one.
    const root = realpathSync(
      fileURLToPath(new URL('../analyzer/fixtures/next-server', import.meta.url)),
    );
    const chunks = join(root, '.next', 'server', 'chunks', 'ssr');
    const error = new Error('boom from /boom');
    error.stack = [
      'Error: boom from /boom',
      `    at d (${join(chunks, '[root-of-the-server]__boom._.js')}:1:52)`,
      `    at d (${join(chunks, '[root-of-the-server]__nomap._.js')}:1:52)`,
      '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)',
    ].join('\n');
    reportNextError(error, RENDER_REQUEST, RENDER_CONTEXT, options({ root }));
    await waitFor(
      () => intake.requests.length === 1,
      10_000,
      () => 'one request',
    );
    expect(schemaErrors(JSON.parse(intake.requests[0]?.body ?? '{}'))).toEqual([]);
    expect(bodies()[0]?.groups[0]?.frames).toEqual([
      { inApp: true, path: 'lib/thrower.ts', line: 10, column: 21, function: 'd' },
      {
        inApp: true,
        path: '.next/server/chunks/ssr/[root-of-the-server]__nomap._.js',
        line: 1,
        column: 52,
        function: 'd',
        unmapped: true,
      },
      { inApp: false, function: 'process.processTicksAndRejections' },
    ]);
    expect(warnings).toEqual([]);
  });

  it('never sends the message, the digest, the request path, a header or the route', async () => {
    const request = { ...RENDER_REQUEST, path: '/blog/hello?user=42' };
    const context = { ...RENDER_CONTEXT, routePath: '/blog/[slug]' };
    reportNextError(serverComponentError(), request, context, options());
    await waitFor(
      () => intake.requests.length === 1,
      10_000,
      () => 'one request',
    );
    const body = intake.requests[0]?.body ?? '';
    for (const text of ['4242', 'example.com', '2401234567', 'digest', 'user=42', 'sid=1', ROOT]) {
      expect(body).not.toContain(text);
    }
    for (const text of ['routePath', '/blog', 'slug', 'hello']) {
      expect(body).not.toContain(text);
    }
  });

  it('AC2 (CORE-1151): an error without a routePath reaches the receiver once', async () => {
    const context = { routerKind: 'App Router', routeType: 'render' };
    reportNextError(serverComponentError(), RENDER_REQUEST, context, options());
    await waitFor(
      () => intake.requests.length >= 1,
      10_000,
      () => 'one request',
    );
    await sleep(200);
    expect(intake.requests).toHaveLength(1);
    expect(bodies()[0]?.groups).toMatchObject([{ class: 'Error', origin: 'handled', count: 1 }]);
    expect(warnings).toEqual([]);
  });

  it('with a receiver that answers after 2 s, a route handler 500 is not delayed by more than 50 ms', async () => {
    intake.respond((res) => {
      setTimeout(() => res.writeHead(202).end(), 2000);
    });
    const handed: Promise<unknown>[] = [];
    (globalThis as ContextGlobal)[REQUEST_CONTEXT] = {
      get: () => ({ waitUntil: (promise: Promise<unknown>) => handed.push(promise) }),
    };
    // The recipe's hook, called as Next calls it for a route handler: awaited before the 500.
    const onRequestError = async (
      error: unknown,
      request: unknown,
      context: unknown,
    ): Promise<void> => {
      reportNextError(error, request, context, options());
      await Promise.resolve();
    };
    let hookMs = Number.NaN;
    const app: Server = createServer((req, res) => {
      void (async () => {
        try {
          throw routeHandlerError();
        } catch (error) {
          const start = performance.now();
          await onRequestError(error, ROUTE_REQUEST, ROUTE_CONTEXT);
          hookMs = performance.now() - start;
          res.writeHead(500).end('internal error\n');
        }
      })();
    });
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = app.address() as AddressInfo;
      const start = performance.now();
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          { host: '127.0.0.1', port, path: '/api/boom', agent: false },
          (r) => {
            r.resume();
            r.on('end', () => resolve(r.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });
      const responseMs = performance.now() - start;
      expect(status).toBe(500);
      expect(hookMs).toBeLessThan(50);
      // The 500 arrived while the receiver was still holding the report.
      expect(responseMs).toBeLessThan(1000);
      // The report itself still completes, after the receiver's 2 s.
      expect(handed).toHaveLength(1);
      await handed[0];
      expect(intake.requests).toHaveLength(1);
      expect(warnings).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => app.close(() => resolve()));
    }
  });

  it('hands the send to the waitUntil of the @vercel/request-context global, and the promise resolves once the receiver answered', async () => {
    const handed: Promise<unknown>[] = [];
    (globalThis as ContextGlobal)[REQUEST_CONTEXT] = {
      get: () => ({ waitUntil: (promise: Promise<unknown>) => handed.push(promise) }),
    };
    reportNextError(routeHandlerError(), ROUTE_REQUEST, ROUTE_CONTEXT, options());
    expect(handed).toHaveLength(1);
    await expect(handed[0]).resolves.toBeUndefined();
    expect(intake.requests).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('without the global, or with one that throws, the send still happens and nothing throws', async () => {
    expect(() => {
      reportNextError(routeHandlerError(), ROUTE_REQUEST, ROUTE_CONTEXT, options());
    }).not.toThrow();
    (globalThis as ContextGlobal)[REQUEST_CONTEXT] = {
      get: () => {
        throw new Error('broken platform');
      },
    };
    expect(() => {
      reportNextError(routeHandlerError(2), ROUTE_REQUEST, ROUTE_CONTEXT, options());
    }).not.toThrow();
    (globalThis as ContextGlobal)[REQUEST_CONTEXT] = { get: 'not a function' };
    expect(() => {
      reportNextError(routeHandlerError(3), ROUTE_REQUEST, ROUTE_CONTEXT, options());
    }).not.toThrow();
    await waitFor(
      () => intake.requests.length === 3,
      10_000,
      () => 'three requests',
    );
  });

  it('with no key configured, fetch is never called', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const env = { PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url, VERCEL_GIT_COMMIT_SHA: COMMIT };
    reportNextError(routeHandlerError(), ROUTE_REQUEST, ROUTE_CONTEXT, { env });
    reportNextError(routeHandlerError(), ROUTE_REQUEST, ROUTE_CONTEXT, {
      env: { ...env, PHARN_NODE_DIAGNOSTICS_PHARN_KEY: '' },
    });
    reportNextError(routeHandlerError(), undefined, undefined, { env, key: '' });
    await sleep(100);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(intake.requests).toHaveLength(0);
  });

  it('sends nothing from a deployment whose VERCEL_ENV is not production, unless it has its own preview key', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const VERCEL_ENV of ['preview', 'development']) {
      reportNextError(routeHandlerError(), ROUTE_REQUEST, ROUTE_CONTEXT, {
        ...options(),
        env: {
          PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
          PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
          VERCEL_ENV,
        },
      });
    }
    await sleep(100);
    expect(fetchSpy).not.toHaveBeenCalled();

    reportNextError(routeHandlerError(), ROUTE_REQUEST, ROUTE_CONTEXT, {
      ...options(),
      env: {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY: PREVIEW_KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
        VERCEL_ENV: 'preview',
      },
    });
    reportNextError(routeHandlerError(2), ROUTE_REQUEST, ROUTE_CONTEXT, {
      ...options(),
      previewKey: PREVIEW_KEY,
      env: { PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url, VERCEL_ENV: 'preview' },
    });
    await waitFor(
      () => intake.requests.length === 2,
      10_000,
      () => 'two preview requests',
    );
    for (const request of intake.requests) {
      expect(request.headers.authorization).toBe(`Bearer ${PREVIEW_KEY}`);
    }
  });

  it('off Vercel (no VERCEL_ENV) the key alone sends, and the commit comes from PHARN_NODE_DIAGNOSTICS_COMMIT first', async () => {
    reportNextError(routeHandlerError(), ROUTE_REQUEST, ROUTE_CONTEXT, {
      ...options(),
      env: {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
        PHARN_NODE_DIAGNOSTICS_COMMIT: 'ABCDEF1',
        VERCEL_GIT_COMMIT_SHA: COMMIT,
      },
    });
    await waitFor(
      () => intake.requests.length === 1,
      10_000,
      () => 'one request',
    );
    expect(bodies()[0]?.groups[0]?.commit).toBe('abcdef1');
  });

  it('never throws into the hook: a bad key, a bad URL or an odd value is reported to onError without quoting the key', async () => {
    const bad = 'bad key\nInjected: 1';
    expect(() => {
      reportNextError(new Error('x'), undefined, undefined, options({ key: bad }));
    }).not.toThrow();
    expect(() => {
      reportNextError(new Error('x'), undefined, undefined, options({ url: 'not a url' }));
    }).not.toThrow();
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    for (const warning of warnings) {
      expect(warning.message).toMatch(/^pharn\.dev link: /);
      expect(warning.message).not.toContain('Injected');
    }

    warnings = [];
    for (const value of ['a thrown string', null, undefined, 42, { odd: true }]) {
      expect(() => {
        reportNextError(value, undefined, undefined, options());
      }).not.toThrow();
    }
    await waitFor(
      () => intake.requests.length === 5,
      10_000,
      () => 'five requests',
    );
    expect(bodies().map((b) => b.groups[0]?.class)).toEqual(
      expect.arrayContaining(['string', 'null', 'undefined', 'number', 'Object']),
    );
  });

  it('reports a failed send once per failure streak, to onError, naming the origin but never the key', async () => {
    const handed: Promise<unknown>[] = [];
    (globalThis as ContextGlobal)[REQUEST_CONTEXT] = {
      get: () => ({ waitUntil: (promise: Promise<unknown>) => handed.push(promise) }),
    };
    let elapsedMs = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => now() + elapsedMs);

    intake.respond((res) => res.writeHead(500).end());
    reportNextError(routeHandlerError(), undefined, undefined, options());
    reportNextError(routeHandlerError(2), undefined, undefined, options());
    await Promise.all(handed);
    expect(intake.requests).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain(new URL(intake.url).origin);
    expect(warnings[0]?.message).not.toContain(KEY);

    // After the pause a success ends the streak. It carries the errors of the failed requests too.
    intake.respond((res) => res.writeHead(202).end());
    elapsedMs = DEFAULT_PAUSE_MS;
    reportNextError(routeHandlerError(3), undefined, undefined, options());
    await Promise.all(handed);
    expect(intake.requests).toHaveLength(3);
    expect(bodies()[2]?.groups.map((group) => group.count)).toEqual([3]);

    // The next failure is reported again. A refused key does not pause and loses its error.
    intake.respond((res) => res.writeHead(401).end());
    reportNextError(routeHandlerError(4), undefined, undefined, options());
    await Promise.all(handed);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]?.message).toMatch(/refused/);
    intake.respond((res) => res.writeHead(202).end());
    reportNextError(routeHandlerError(5), undefined, undefined, options());
    await Promise.all(handed);
    expect(intake.requests).toHaveLength(5);
    expect(bodies()[4]?.groups.map((group) => group.count)).toEqual([1]);
  });

  it('a frame named by a file: URL inside the root is in-app; one outside the root is not', async () => {
    // A path of this platform (with a drive letter on Windows), as a file: URL names it.
    const localRoot = resolve('/var/task');
    const error = new Error('x');
    error.stack = [
      'Error: x',
      `    at load (${pathToFileURL(join(localRoot, '.next', 'server', 'chunks', 'a.js')).href}:1:10)`,
      '    at other (/srv/elsewhere/b.js:2:20)',
      '    at remote (file://host/share/c.js:3:30)',
    ].join('\n');
    reportNextError(error, undefined, undefined, options({ root: localRoot }));
    await waitFor(
      () => intake.requests.length === 1,
      10_000,
      () => 'one request',
    );
    expect(bodies()[0]?.groups[0]?.frames).toEqual([
      {
        inApp: true,
        path: '.next/server/chunks/a.js',
        line: 1,
        column: 10,
        function: 'load',
        unmapped: true,
      },
      { inApp: false, function: 'other' },
      { inApp: false, function: 'remote' },
    ]);
  });

  it('an error whose class the payload cannot carry is reported, not sent; without onError it is a process warning, as when onError throws', async () => {
    class Błąd extends Error {}
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const emitted: unknown[] = [];
    const emitSpy = vi.spyOn(process, 'emitWarning').mockImplementation((warning) => {
      emitted.push(warning);
    });
    reportNextError(new Błąd('x'), undefined, undefined, {
      ...options(),
      onError: () => {
        throw new Error('callback failed');
      },
    });
    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(String((emitted[0] as Error).message)).toMatch(/cannot be sent/);
    expect(fetchSpy).not.toHaveBeenCalled();

    // A success ends the streak; then a failure without onError is a process warning.
    reportNextError(routeHandlerError(), undefined, undefined, options());
    await waitFor(
      () => intake.requests.length === 1,
      10_000,
      () => 'one request',
    );
    await sleep(100);
    const withoutOnError = options();
    delete withoutOnError.onError;
    reportNextError(new Błąd('x'), undefined, undefined, withoutOnError);
    expect(emitSpy).toHaveBeenCalledTimes(2);
    reportNextError(routeHandlerError(2), undefined, undefined, options());
    await waitFor(
      () => intake.requests.length === 2,
      10_000,
      () => 'two requests',
    );
    await sleep(100);
  });
});

describe('pharn-node-diagnostics/pharn without the agent', () => {
  it('importing the built entry, reporting an error and counting a request starts no sampler, request tracing or timer', () => {
    for (const format of ['esm', 'cjs'] as const) {
      const entry = join(repoRoot, 'dist', format, 'pharn', 'index.js');
      // PROBE_ENTRY is the built entry. The script is fixed text, so a character in the path
      // cannot change what node runs.
      const body =
        format === 'esm'
          ? `const { pathToFileURL } = await import('node:url');
const entry = process.env.PROBE_ENTRY;
if (typeof entry !== 'string' || entry.length === 0) throw new Error('PROBE_ENTRY is required');
const m = await import(pathToFileURL(entry).href);
const http = await import('node:http');
const events = await import('node:events');
const emit = http.Server.prototype.emit;
m.reportNextError(new Error('x'), {}, {}, { env: {} });
m.countRequest();
void m.reportError(new Error('x'), { env: {} });
void m.wrapHandler(async () => 1)();
process.stdout.write(JSON.stringify({
  agent: globalThis[Symbol.for('pharn-node-diagnostics.agent')] !== undefined,
  patched: http.Server.prototype.emit !== emit || emit !== events.EventEmitter.prototype.emit,
  timers: process.getActiveResourcesInfo().filter((r) => r === 'Timeout' || r === 'Immediate'),
}));`
          : `const entry = process.env.PROBE_ENTRY;
if (typeof entry !== 'string' || entry.length === 0) throw new Error('PROBE_ENTRY is required');
const m = require(entry);
const http = require('node:http');
const events = require('node:events');
const emit = http.Server.prototype.emit;
m.reportNextError(new Error('x'), {}, {}, { env: {} });
m.countRequest();
void m.reportError(new Error('x'), { env: {} });
void m.wrapHandler(async () => 1)();
process.stdout.write(JSON.stringify({
  agent: globalThis[Symbol.for('pharn-node-diagnostics.agent')] !== undefined,
  patched: http.Server.prototype.emit !== emit || emit !== events.EventEmitter.prototype.emit,
  timers: process.getActiveResourcesInfo().filter((r) => r === 'Timeout' || r === 'Immediate'),
}));`;
      const run = spawnSync(
        process.execPath,
        format === 'esm' ? ['--input-type=module', '-e', body] : ['-e', body],
        {
          env: cliEnv({ PROBE_ENTRY: entry, PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY }),
          encoding: 'utf8',
          timeout: 30_000,
        },
      );
      expect(run.stderr).toBe('');
      expect(JSON.parse(run.stdout)).toEqual({ agent: false, patched: false, timers: [] });
    }
  });
});
