import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sleep, waitFor } from '../../test/support.js';
import { startAgent } from '../agent/auto-start.js';
import { setCaptureErrorSink } from '../agent/capture-error.js';
import { disable, drainSpans } from '../agent/http-tracing.js';
import { recordRoute, setRecordRouteSink } from '../agent/record-route.js';
import { stopRequestCounter } from '../agent/request-counter.js';
import type { TraceSpan } from '../agent/span-buffer.js';
import { markObservatoryRuns } from '../shared/observatory-mark.js';
import { startIntake, type Intake } from './fixtures/intake.js';
import { reportNextError, type NextErrorReporterOptions } from './next.js';

// CORE-1151: `reportNextError` in a process that runs the agent, called in the failed request's
// async context as Next.js calls `onRequestError`. The agent's error line and the request's span
// carry the route template of `context.routePath`; the arguments are plain objects shaped like
// Next's.

const CAPTURE_SINK = Symbol.for('pharn-node-diagnostics.captureError');
const OBSERVATORY_MARK = Symbol.for('pharn-node-diagnostics.observatory.runs');
/** What the reporter keeps per process: each test starts without it. */
const SHARED_STATE = Symbol.for('pharn-node-diagnostics.pharn.inProcess');
/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'route'].join('-');
const WAIT_MS = 10_000;

const globals = globalThis as Record<symbol, unknown>;

// Above WAIT_MS, so a wait that fails says what it waited for.
vi.setConfig({ testTimeout: 3 * WAIT_MS });

type Line = Record<string, unknown>;

let text: string;
let stop: (() => Promise<void>) | undefined;
let server: Server;
let port: number;
/** What the app does with a request; the hook runs in here, in the request's context. */
let handle: (path: string, end: () => void) => void;

function errorLines(): Line[] {
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Line)
    .filter((line) => line['type'] === 'error');
}

async function errorsWritten(count: number): Promise<Line[]> {
  await waitFor(
    () => errorLines().length >= count,
    WAIT_MS,
    () => `${String(count)} error lines\n${text}`,
  );
  // Time for a line too many.
  await sleep(50);
  expect(errorLines()).toHaveLength(count);
  return errorLines();
}

function request(path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    }).on('error', reject);
  });
}

/** The hook as Next.js calls it: the error, the request and where it happened. */
function onRequestError(path: string, context: unknown, options: NextErrorReporterOptions): void {
  reportNextError(
    new Error('cannot render the page'),
    { path, method: 'GET', headers: {} },
    context,
    options,
  );
}

function appRouter(routePath: string): Record<string, unknown> {
  return { routerKind: 'App Router', routePath, routeType: 'render' };
}

/** One failed request to `path`, reported with `context`: its error line and its span. */
async function failedRequest(
  path: string,
  context: unknown,
): Promise<{ line: Line; span: TraceSpan }> {
  handle = (asked, end) => {
    onRequestError(asked, context, { env: {} });
    end();
  };
  expect(await request(path)).toBe(500);
  const [line] = await errorsWritten(1);
  const { spans } = drainSpans();
  expect(spans).toHaveLength(1);
  return { line: line as Line, span: spans[0] as TraceSpan };
}

/** Starts the agent; its lines go to `text`. */
function startTheAgent(): void {
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      text += chunk.toString('utf8');
      callback();
    },
  });
  // Spans stay in the tracer's buffer with an in-process output: a test reads them there.
  stop = startAgent(() => ({ destination, onUncaughtError: () => undefined }));
}

function agentTakesErrors(): Promise<void> {
  return waitFor(
    () => Object.hasOwn(globalThis, CAPTURE_SINK),
    WAIT_MS,
    () => 'the agent',
  );
}

beforeEach(async () => {
  text = '';
  delete globals[SHARED_STATE];
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_INTERVAL_MS', '20');
  drainSpans();
  startTheAgent();
  await agentTakesErrors();
  server = createServer((req, res) => {
    handle(req.url ?? '', () => res.writeHead(500).end());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await stop?.();
  vi.unstubAllEnvs();
  setCaptureErrorSink(undefined);
  setRecordRouteSink(undefined);
  disable();
  stopRequestCounter();
  drainSpans();
  delete globals[SHARED_STATE];
  delete globals[OBSERVATORY_MARK];
});

describe('reportNextError and the route template (CORE-1151)', () => {
  it('AC1: the error line and the span of a request to /blog/hello carry /blog/[slug]', async () => {
    const { line, span } = await failedRequest('/blog/hello', appRouter('/blog/[slug]'));
    expect(line).toMatchObject({ origin: 'handled', class: 'Error', route: '/blog/[slug]' });
    expect(line['traceId']).toBe(span.traceId);
    expect(JSON.stringify(line)).not.toContain('hello');
    expect(span).toMatchObject({ path: '/blog/hello', statusCode: 500, route: '/blog/[slug]' });
  });

  it.each([
    ['App Router', '/(shop)/blog/[slug]/page', '/blog/[slug]'],
    ['App Router', '/(shop)/api/x/[id]/route', '/api/x/[id]'],
    ['App Router', '/(shop)/(eu)/cart/page', '/cart'],
    ['App Router', '/dashboard/@team/members/page', '/dashboard/members'],
    ['App Router', '/page', '/'],
    ['App Router', '/(home)/page', '/'],
    ['App Router', '/', '/'],
    ['App Router', '/feed/@modal/(.)photo/[id]/page', '/feed/(.)photo/[id]'],
    ['App Router', '/feed/(..)(..)photo/[id]', '/feed/(..)(..)photo/[id]'],
    ['App Router', '/docs/[[...path]]', '/docs/[[...path]]'],
    // Accepted: a folder named like Next's own files loses its last segment.
    ['App Router', '/blog/page', '/blog'],
    ['Pages Router', '/api/route', '/api/route'],
    ['App Router', '/docs/[...path]', '/docs/[...path]'],
    ['Pages Router', '/legacy/[id]', '/legacy/[id]'],
    // Next.js 16.4.6 passes this one to the Edge runtime's hook only, where the recipe does nothing.
    ['Pages Router', '/proxy', '/proxy'],
  ])('AC1: %s, %s is recorded as %s', async (routerKind, routePath, template) => {
    const context = { routerKind, routePath, routeType: 'render' };
    const { line, span } = await failedRequest('/asked/by/user', context);
    expect(line['route']).toBe(template);
    expect(span.route).toBe(template);
  });

  it('AC1: two requests in progress keep their own templates', async () => {
    const waiting: (() => void)[] = [];
    handle = (path, end) => {
      void new Promise<void>((resolve) => waiting.push(resolve)).then(() => {
        const routePath = path.startsWith('/blog') ? '/blog/[slug]' : '/shop/[id]';
        onRequestError(path, appRouter(routePath), { env: {} });
        end();
      });
      if (waiting.length === 2) waiting.reverse().forEach((resume) => resume());
    };
    await Promise.all([request('/blog/hello'), request('/shop/7')]);
    const lines = await errorsWritten(2);
    const { spans } = drainSpans();
    expect(spans.map((span) => [span.path, span.route]).sort()).toEqual([
      ['/blog/hello', '/blog/[slug]'],
      ['/shop/7', '/shop/[id]'],
    ]);
    for (const span of spans) {
      expect(lines.find((line) => line['traceId'] === span.traceId)?.['route']).toBe(span.route);
    }
  });

  it('a request the app sends after the hook is still a child of the failed request, which has the route', async () => {
    const upstream = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      const upstreamPort = (upstream.address() as AddressInfo).port;
      handle = (path, end) => {
        onRequestError(path, appRouter('/blog/[slug]'), { env: {} });
        get({ host: '127.0.0.1', port: upstreamPort, path: '/log', agent: false }, (res) => {
          res.resume();
          res.on('end', end);
        });
      };
      expect(await request('/blog/hello')).toBe(500);
      await errorsWritten(1);
      const { spans } = drainSpans();
      const failed = spans.find((span) => span.path === '/blog/hello');
      const sent = spans.find((span) => span.kind === 'client');
      expect(failed).toMatchObject({ route: '/blog/[slug]', statusCode: 500 });
      expect(sent).toMatchObject({ traceId: failed?.traceId, parentSpanId: failed?.spanId });
      expect(sent).not.toHaveProperty('route');
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('AC1: an error reported after the span is written has the template; the span does not', async () => {
    let report = (): void => undefined;
    const written = new Promise<void>((resolve) => {
      report = resolve;
    });
    handle = (path, end) => {
      end();
      // In the request's context, once the test has seen the span.
      void written.then(() => onRequestError(path, appRouter('/blog/[slug]'), { env: {} }));
    };
    await request('/blog/hello');
    const spans: TraceSpan[] = [];
    await waitFor(
      () => {
        spans.push(...drainSpans().spans);
        return spans.length > 0;
      },
      WAIT_MS,
      () => 'the span',
    );
    report();
    const [line] = await errorsWritten(1);
    expect(line).toMatchObject({ route: '/blog/[slug]', traceId: spans[0]?.traceId });
    expect(spans[0]).not.toHaveProperty('route');
  });

  it.each([
    undefined,
    null,
    {},
    { routePath: '' },
    { routePath: 42 },
    { routePath: 'blog' },
    { routerKind: 'App Router', routePath: '' },
  ])('AC2: with the context %j the error is recorded without a route', async (context) => {
    const { line, span } = await failedRequest('/blog/hello', context);
    expect(line).toMatchObject({ origin: 'handled', class: 'Error', traceId: span.traceId });
    expect(line).not.toHaveProperty('route');
    expect(span).not.toHaveProperty('route');
  });

  it.each([
    ['stays without a routePath', {}, '/users/:id'],
    ['is replaced by a routePath', appRouter('/users/[id]'), '/users/[id]'],
  ])('AC2: a route another integration recorded %s', async (_name, context, route) => {
    handle = (path, end) => {
      recordRoute(undefined, () => '/users/:id');
      onRequestError(path, context, { env: {} });
      end();
    };
    expect(await request('/users/7')).toBe(500);
    const [line] = await errorsWritten(1);
    expect(line).toMatchObject({ route });
    expect(drainSpans().spans.map((span) => span.route)).toEqual([route]);
  });

  it('an error Next.js reports twice, then with the file entry, is one line with the route', async () => {
    const error = new Error('cannot revalidate');
    handle = (path, end) => {
      for (const routePath of ['/isr/[slug]', '/isr/[slug]/page']) {
        reportNextError(error, { path, method: 'GET', headers: {} }, appRouter(routePath), {
          env: {},
        });
      }
      end();
    };
    await request('/isr/one');
    const [line] = await errorsWritten(1);
    expect(line).toMatchObject({ class: 'Error', route: '/isr/[slug]' });
  });

  it('never throws into the hook, whatever the context does when it is read', async () => {
    const context = {
      get routePath(): string {
        throw new Error('unreadable');
      },
    };
    const { line } = await failedRequest('/blog/hello', context);
    expect(line).not.toHaveProperty('route');
  });
});

describe('reportNextError next to an observatory in the process (CORE-1151)', () => {
  let intake: Intake;
  let env: Record<string, string>;

  beforeEach(async () => {
    intake = await startIntake();
    env = { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY, PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url };
  });
  afterEach(() => intake.close());

  async function requestsSent(count: number): Promise<void> {
    await waitFor(
      () => intake.requests.length >= count,
      WAIT_MS,
      () => `${String(count)} requests to the intake`,
    );
    // Time for a request too many.
    await sleep(300);
    expect(intake.requests).toHaveLength(count);
  }

  it.each([
    ['sends the error itself when no observatory runs', false, true, 1, 1],
    ['leaves the send to an observatory whose agent takes errors', true, true, 1, 0],
    ['sends the error itself when the agent of the observatory has stopped', true, false, 0, 1],
  ])('%s', async (_name, observatory, agentRuns, lines, sent) => {
    if (observatory) markObservatoryRuns();
    if (!agentRuns) await stop?.();
    handle = (path, end) => {
      onRequestError(path, appRouter('/blog/[slug]'), { env });
      end();
    };
    await request('/blog/hello');
    await errorsWritten(lines);
    await requestsSent(sent);
    expect(errorLines()).toHaveLength(lines);
  });

  it('sends the error itself while the agent reads its config, and no line follows', async () => {
    await stop?.();
    markObservatoryRuns();
    startTheAgent();
    // Started, but it takes no errors until its config is read.
    expect(Object.hasOwn(globalThis, CAPTURE_SINK)).toBe(false);
    onRequestError('/blog/hello', appRouter('/blog/[slug]'), { env });
    await agentTakesErrors();
    await requestsSent(1);
    expect(errorLines()).toEqual([]);
  });
});
