import { EventEmitter } from 'node:events';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import fastify, {
  type FastifyInstance,
  type FastifyPluginCallback,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  captureError,
  createHandledErrorRecorder,
  setCaptureErrorSink,
} from '../agent/capture-error.js';
import type { ErrorRecord } from '../agent/error-record.js';
import {
  disable,
  drainSpans,
  enable,
  requestTrace,
  setRequestRoute,
} from '../agent/http-tracing.js';
import { setRecordRouteSink } from '../agent/record-route.js';
import type { TraceSpan } from '../agent/span-buffer.js';
import { pharnNodeDiagnosticsPlugin } from './index.js';

// The plugin on a real Fastify 5 app, with the agent's tracer and error recorder running in this
// process. What Fastify does with hooks and `routeOptions.url` is pinned here, not assumed.

let written: ErrorRecord[] = [];

function startAgent(): void {
  written = [];
  let clock = 0;
  const recorder = createHandledErrorRecorder({
    write: (record) => {
      written.push(record);
    },
    includeMessage: false,
    // Each call is in its own second, so the rate cap never hides a duplicate.
    now: () => (clock += 1_000),
  });
  enable();
  setCaptureErrorSink((error, request) => {
    recorder.record(error, request === undefined ? undefined : requestTrace(request));
  });
  setRecordRouteSink(setRequestRoute);
}

function stopAgent(): void {
  setCaptureErrorSink(undefined);
  setRecordRouteSink(undefined);
  disable();
  drainSpans();
}

type Answer = { status: number; headers: IncomingHttpHeaders; body: string };
type Content = { type: string; text: string };

const JSON_BODY: Content = { type: 'application/json', text: '{"name":"s3cret"}' };

function send(port: number, method: string, path: string, content?: Content): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers = content === undefined ? {} : { 'content-type': content.type };
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers, agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(content?.text);
  });
}

/** Runs `use` with the port `app` listens on, then closes it. */
async function serve<T>(app: FastifyInstance, use: (port: number) => Promise<T>): Promise<T> {
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    return await use((app.server.address() as AddressInfo).port);
  } finally {
    await app.close();
  }
}

/** Polls `condition` every 5 ms for up to 5 s. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i += 1) {
    await delay(5);
  }
  expect(condition(), what).toBe(true);
}

type Outcome = Answer & { span: TraceSpan | undefined; errors: ErrorRecord[] };

/** One request: the answer, its span, and the errors recorded. */
async function outcomeOf(
  port: number,
  path: string,
  method = 'GET',
  content?: Content,
): Promise<Outcome> {
  drainSpans();
  written = [];
  const answer = await send(port, method, path, content);
  // The client can see the end of a response a tick before the server's finish event.
  await delay(10);
  const { spans } = drainSpans();
  expect(spans.length).toBeLessThanOrEqual(1);
  return { ...answer, span: spans[0], errors: written };
}

/** One request to `app`, which listens for it alone. */
function run(
  app: FastifyInstance,
  path: string,
  method?: string,
  content?: Content,
): Promise<Outcome> {
  return serve(app, (port) => outcomeOf(port, path, method, content));
}

beforeEach(startAgent);
afterAll(stopAgent);

const ok = (): string => 'ok';
const fail = (): never => {
  throw new TypeError('failed');
};
/** A handler that throws an error with `statusCode`, as `http-errors` ones have. */
const failWith = (statusCode: number) => (): never => {
  throw Object.assign(new TypeError('failed'), { statusCode });
};

/** An app with the plugin on the root instance. */
function appWithPlugin(): FastifyInstance {
  const app = fastify();
  app.register(pharnNodeDiagnosticsPlugin);
  return app;
}

/** The answer has `status`, and the one error and the span share the trace id and `/users/:id`. */
function expectOneError({ status, span, errors }: Outcome, expected = 500) {
  expect(status).toBe(expected);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({ origin: 'handled', class: 'TypeError', route: '/users/:id' });
  expect(span).toMatchObject({
    statusCode: expected,
    path: '/users/s3cret',
    route: '/users/:id',
  });
  expect(errors[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(errors[0]?.traceId).toBe(span?.traceId);
  expect(JSON.stringify(errors)).not.toContain('s3cret');
}

/** The answer and the span have `expected`, the span has `/users/:id`, and no error was recorded. */
function expectNoError({ status, span, errors }: Outcome, expected: number) {
  expect(status).toBe(expected);
  expect(span).toMatchObject({ statusCode: expected, route: '/users/:id' });
  expect(errors).toEqual([]);
}

describe('AC-1: a handler error is reported once, with its route template and trace id', () => {
  const failing: Record<string, (request: FastifyRequest, reply: FastifyReply) => unknown> = {
    'a synchronous throw': fail,
    'a rejected promise': async () => {
      await Promise.resolve();
      throw new TypeError('failed');
    },
    'reply.send(err)': (_request, reply) => {
      reply.send(new TypeError('failed'));
    },
  };

  for (const [name, handler] of Object.entries(failing)) {
    it(`${name}: one handled error, and Fastify still answers 500`, async () => {
      const app = appWithPlugin();
      app.get('/users/:id', handler);
      expectOneError(await run(app, '/users/s3cret'));
    });
  }

  it('a throw in a POST handler after a JSON body', async () => {
    const app = appWithPlugin();
    let body: unknown;
    app.post('/users/:id', (request) => {
      body = request.body;
      return fail();
    });
    expectOneError(await run(app, '/users/s3cret', 'POST', JSON_BODY));
    expect(body).toEqual({ name: 's3cret' });
  });

  it('is still one error when the plugin is registered twice', async () => {
    const app = appWithPlugin();
    app.register(pharnNodeDiagnosticsPlugin);
    app.get('/users/:id', fail);
    expectOneError(await run(app, '/users/s3cret'));
  });

  it('is still one error when the plugin is registered at the root and in a child', async () => {
    const app = appWithPlugin();
    app.register((child, _options, done) => {
      child.register(pharnNodeDiagnosticsPlugin);
      child.get('/users/:id', fail);
      done();
    });
    expectOneError(await run(app, '/users/s3cret'));
  });

  it('is still one error when the handler calls captureError with it too', async () => {
    const app = appWithPlugin();
    app.get('/users/:id', () => {
      const error = new TypeError('failed');
      captureError(error);
      throw error;
    });
    expectOneError(await run(app, '/users/s3cret'));
  });

  for (const first of ['its hook', 'the plugin']) {
    it(`is still one error when an onError hook of the app calls captureError too, ${first} first`, async () => {
      const app = fastify();
      if (first === 'the plugin') {
        app.register(pharnNodeDiagnosticsPlugin);
      }
      app.addHook('onError', async (_request, _reply, error) => {
        captureError(error);
      });
      if (first === 'its hook') {
        app.register(pharnNodeDiagnosticsPlugin);
      }
      app.get('/users/:id', fail);
      expectOneError(await run(app, '/users/s3cret'));
    });
  }

  it("gives the same error to the app's error handler, which decides the response", async () => {
    const thrown = new TypeError('failed');
    let received: unknown;
    const app = appWithPlugin();
    app.setErrorHandler((error, _request, reply) => {
      received = error;
      return reply.code(418).send('teapot');
    });
    app.get('/users/:id', () => {
      throw thrown;
    });
    const outcome = await run(app, '/users/s3cret');
    expectOneError(outcome, 418);
    expect(outcome.body).toBe('teapot');
    expect(received).toBe(thrown);
  });

  it('an error handler that throws another error: only the first error is reported', async () => {
    const app = appWithPlugin();
    app.setErrorHandler(() => {
      throw new RangeError('handler failed');
    });
    app.get('/users/:id', fail);
    const outcome = await run(app, '/users/s3cret');
    expectOneError(outcome);
    expect(outcome.body).toContain('handler failed');
  });

  it('an error handler that calls reply.send(error): one error', async () => {
    const app = appWithPlugin();
    app.setErrorHandler((error, _request, reply) => {
      reply.send(error);
    });
    app.get('/users/:id', fail);
    expectOneError(await run(app, '/users/s3cret'));
  });

  it('a failing preHandler hook', async () => {
    const app = appWithPlugin();
    app.addHook('preHandler', async () => fail());
    app.get('/users/:id', ok);
    expectOneError(await run(app, '/users/s3cret'));
  });

  it('a failing onRequest hook added before the plugin', async () => {
    const app = fastify();
    app.addHook('onRequest', async () => fail());
    app.register(pharnNodeDiagnosticsPlugin);
    app.get('/users/:id', ok);
    expectOneError(await run(app, '/users/s3cret'));
  });

  it('reply.code(400).send(err) is reported: the error itself has no status', async () => {
    const app = appWithPlugin();
    app.get('/users/:id', (_request, reply) => {
      reply.code(400).send(new TypeError('failed'));
    });
    expectOneError(await run(app, '/users/s3cret'), 400);
  });

  it('a failed schema validation (400) is not reported', async () => {
    const app = appWithPlugin();
    const schema = { body: { type: 'object', required: ['age'] } };
    app.post('/users/:id', { schema }, ok);
    expectNoError(await run(app, '/users/s3cret', 'POST', JSON_BODY), 400);
  });

  it('a body that is not valid JSON (400) is not reported', async () => {
    const app = appWithPlugin();
    app.post('/users/:id', ok);
    const content = { type: 'application/json', text: '{"name":' };
    expectNoError(await run(app, '/users/s3cret', 'POST', content), 400);
  });

  it('a body of an unknown content type (415) is not reported', async () => {
    const app = appWithPlugin();
    app.post('/users/:id', ok);
    const content = { type: 'application/x-unknown', text: 's3cret' };
    expectNoError(await run(app, '/users/s3cret', 'POST', content), 415);
  });

  it('an error thrown with a statusCode of 404 is not reported', async () => {
    const app = appWithPlugin();
    app.get('/users/:id', failWith(404));
    expectNoError(await run(app, '/users/s3cret'), 404);
  });

  it('an error with a statusCode of 404 is not reported when the app answers 500 either', async () => {
    const app = appWithPlugin();
    app.setErrorHandler((_error, _request, reply) => reply.code(500).send('failed'));
    app.get('/users/:id', failWith(404));
    expectNoError(await run(app, '/users/s3cret'), 500);
  });

  it('an error thrown with a statusCode of 503 is reported', async () => {
    const app = appWithPlugin();
    app.get('/users/:id', failWith(503));
    expectOneError(await run(app, '/users/s3cret'), 503);
  });

  it('reply.code(400).send() with a plain object is no error', async () => {
    const app = appWithPlugin();
    app.get('/users/:id', (_request, reply) => reply.code(400).send({ error: 'bad id' }));
    const { status, span, errors } = await run(app, '/users/s3cret');
    expect(status).toBe(400);
    expect(span?.route).toBe('/users/:id');
    expect(errors).toEqual([]);
  });

  it('an error thrown after the response was sent is not passed to onError, so not reported', async () => {
    const app = appWithPlugin();
    app.get('/users/:id', async (_request, reply) => {
      reply.send('ok');
      await Promise.resolve();
      throw new TypeError('late');
    });
    const { status, body, span, errors } = await run(app, '/users/s3cret');
    expect([status, body]).toEqual([200, 'ok']);
    expect(span?.route).toBe('/users/:id');
    expect(errors).toEqual([]);
  });

  it('a not-found handler that throws: one error, without a route', async () => {
    const app = appWithPlugin();
    app.setNotFoundHandler(fail);
    const { status, span, errors } = await run(app, '/users/s3cret');
    expect(status).toBe(500);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ origin: 'handled', class: 'TypeError' });
    expect(errors[0]).not.toHaveProperty('route');
    expect(errors[0]?.traceId).toBe(span?.traceId);
    expect(span).not.toHaveProperty('route');
  });

  it("an error raised in another request's context has its own request's trace id and route", async () => {
    const bus = new EventEmitter();
    let finishOpener: (() => void) | undefined;
    const app = appWithPlugin();
    // Like a pooled connection the first request opened: its events run in that request's context.
    app.get('/opener/:id', (_request, reply) => {
      const timer = setInterval(() => bus.emit('data'), 5);
      finishOpener = () => {
        clearInterval(timer);
        reply.send('ok');
      };
    });
    app.get('/victim/:name', (_request, reply) => {
      bus.once('data', () => {
        reply.send(new TypeError('failed'));
      });
    });
    const spans = await serve(app, async (port) => {
      drainSpans();
      const opener = send(port, 'GET', '/opener/1');
      await until(() => finishOpener !== undefined, 'the opener is in flight');
      try {
        expect((await send(port, 'GET', '/victim/bob')).status).toBe(500);
      } finally {
        finishOpener?.();
      }
      expect((await opener).status).toBe(200);
      await delay(10);
      return new Map(drainSpans().spans.map((span) => [span.path, span]));
    });
    const victim = spans.get('/victim/bob');
    expect(victim?.route).toBe('/victim/:name');
    expect(spans.get('/opener/1')?.route).toBe('/opener/:id');
    expect(victim?.traceId).not.toBe(spans.get('/opener/1')?.traceId);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ traceId: victim?.traceId, route: '/victim/:name' });
  });
});

describe('the plugin leaves the app as it was', () => {
  function answers(plugin: boolean): Promise<Answer[]> {
    const app = plugin ? appWithPlugin() : fastify();
    app.get('/ok', () => ({ ok: true }));
    app.get('/fail', fail);
    app.get('/bad', (_request, reply) => {
      reply.code(400).send(new TypeError('bad'));
    });
    app.register((child, _options, done) => {
      child.setErrorHandler((_error, _request, reply) =>
        reply.code(503).header('x-handler', 'own').send({ own: true }),
      );
      child.get('/custom', fail);
      done();
    });
    return serve(app, async (port) => {
      const all: Answer[] = [];
      for (const path of ['/ok', '/fail', '/custom', '/bad', '/missing']) {
        const answer = await send(port, 'GET', path);
        delete answer.headers.date;
        all.push(answer);
      }
      return all;
    });
  }

  it('status, headers and body are the same with and without it', async () => {
    const withPlugin = await answers(true);
    expect(withPlugin.map((answer) => answer.status)).toEqual([200, 500, 503, 400, 404]);
    expect(withPlugin).toEqual(await answers(false));
  });

  it('with the agent off, requests and errors are answered as usual and nothing is recorded', async () => {
    stopAgent();
    const app = appWithPlugin();
    app.get('/ok/:id', ok);
    app.get('/users/:id', fail);
    await serve(app, async (port) => {
      const nothing = { span: undefined, errors: [] };
      expect(await outcomeOf(port, '/ok/1')).toMatchObject({ status: 200, body: 'ok', ...nothing });
      expect(await outcomeOf(port, '/users/1')).toMatchObject({ status: 500, ...nothing });
    });
  });

  it('app.inject() is answered as usual; its error has no trace and no route', async () => {
    const app = appWithPlugin();
    app.get('/users/:id', fail);
    try {
      expect((await app.inject('/users/s3cret')).statusCode).toBe(500);
      expect(drainSpans().spans).toEqual([]);
      expect(written).toHaveLength(1);
      expect(written[0]).not.toHaveProperty('traceId');
      expect(written[0]).not.toHaveProperty('route');
    } finally {
      await app.close();
    }
  });

  it("fits Fastify's plugin type", () => {
    const plugin: FastifyPluginCallback = pharnNodeDiagnosticsPlugin;
    expect(plugin).toBe(pharnNodeDiagnosticsPlugin);
  });
});

describe('AC-2: the route is the declared URL, never text of the request', () => {
  type Case = {
    name: string;
    routes: (app: FastifyInstance) => void;
    path: string;
    method?: string;
    status?: number;
    route: string | undefined;
  };

  const under = (prefix: string, routes: (child: FastifyInstance) => void) => {
    return (app: FastifyInstance): void => {
      app.register(
        (child, _options, done) => {
          routes(child);
          done();
        },
        { prefix },
      );
    };
  };

  const CASES: Case[] = [
    {
      name: 'a route on the root instance',
      routes: (app) => app.get('/users/:id', ok),
      path: '/users/s3cret?token=s3cret',
      route: '/users/:id',
    },
    {
      name: 'a plugin with a prefix',
      routes: under('/users', (child) => child.get('/:id', ok)),
      path: '/users/s3cret',
      route: '/users/:id',
    },
    {
      name: 'a prefix with a parameter',
      routes: under('/users/:userId', (child) => child.get('/orders/:orderId', ok)),
      path: '/users/s3cret/orders/s3cret',
      route: '/users/:userId/orders/:orderId',
    },
    {
      name: 'nested prefixes',
      routes: under(
        '/a/:a',
        under('/b/:b', (child) => child.get('/c/:c', ok)),
      ),
      path: '/a/s3cret/b/s3cret/c/s3cret',
      route: '/a/:a/b/:b/c/:c',
    },
    {
      name: "a prefix's own root",
      routes: under('/v1', (child) => child.get('/', ok)),
      path: '/v1',
      route: '/v1',
    },
    {
      name: "a prefix's own root, requested with a slash",
      routes: under('/v1', (child) => child.get('/', ok)),
      path: '/v1/',
      route: '/v1',
    },
    {
      name: 'a wildcard',
      routes: (app) => app.get('/files/*', ok),
      path: '/files/s3cret/s3cret',
      route: '/files/*',
    },
    {
      name: 'a parameter with a regular expression',
      routes: (app) => app.get('/orders/:id(^[a-z0-9]+$)', ok),
      path: '/orders/s3cret',
      route: '/orders/:id(^[a-z0-9]+$)',
    },
    {
      name: 'an optional parameter',
      routes: (app) => app.get('/posts/:id?', ok),
      path: '/posts/s3cret',
      route: '/posts/:id?',
    },
    {
      name: 'an optional parameter left out',
      routes: (app) => app.get('/posts/:id?', ok),
      path: '/posts',
      route: '/posts/:id?',
    },
    {
      name: 'the automatic HEAD answer',
      routes: (app) => app.get('/users/:id', ok),
      path: '/users/s3cret',
      method: 'HEAD',
      route: '/users/:id',
    },
    {
      name: 'a 404',
      routes: (app) => app.get('/users/:id', ok),
      path: '/s3cret',
      status: 404,
      route: undefined,
    },
    {
      name: 'a 404 with a not-found handler',
      routes: (app) => app.setNotFoundHandler((_request, reply) => reply.code(404).send('none')),
      path: '/s3cret',
      status: 404,
      route: undefined,
    },
    {
      name: 'a 404 with a not-found handler under a prefix',
      routes: under('/v1', (child) => {
        child.setNotFoundHandler((_request, reply) => reply.code(404).send('none'));
      }),
      path: '/v1/s3cret',
      status: 404,
      route: undefined,
    },
    {
      name: 'a route of another method only',
      routes: (app) => app.post('/users/:id', ok),
      path: '/users/s3cret',
      status: 404,
      route: undefined,
    },
    {
      name: 'reply.callNotFound() in a matched route',
      routes: (app) =>
        app.get('/users/:id', (_request, reply) => {
          reply.callNotFound();
        }),
      path: '/users/s3cret',
      status: 404,
      route: undefined,
    },
    {
      name: 'a malformed URL',
      routes: (app) => app.get('/:id', ok),
      path: '/%zz-s3cret',
      status: 400,
      route: undefined,
    },
  ];

  for (const { name, routes, path, method, status = 200, route } of CASES) {
    it(`${name}: ${route ?? 'no route'}`, async () => {
      const app = appWithPlugin();
      routes(app);
      const outcome = await run(app, path, method);
      expect(outcome.status).toBe(status);
      expect(outcome.span).toBeDefined();
      expect(outcome.span?.route).toBe(route);
      expect(Object.hasOwn(outcome.span ?? {}, 'route')).toBe(route !== undefined);
      expect(outcome.span?.route ?? '').not.toContain('s3cret');
      expect(outcome.errors).toEqual([]);
    });
  }

  it('an error under a prefix with a parameter carries the same route as a success there', async () => {
    const app = appWithPlugin();
    under('/users/:userId', (child) => {
      child.get('/orders/:orderId', (request) => {
        if ((request.query as { fail?: string }).fail === '1') {
          throw new Error(`order ${(request.params as { orderId: string }).orderId} failed`);
        }
        return 'ok';
      });
    })(app);
    await serve(app, async (port) => {
      const success = await outcomeOf(port, '/users/s3cret/orders/s3cret');
      const failure = await outcomeOf(port, '/users/s3cret/orders/s3cret?fail=1');
      expect([success.status, failure.status]).toEqual([200, 500]);
      expect(success.span?.route).toBe('/users/:userId/orders/:orderId');
      expect(failure.span?.route).toBe('/users/:userId/orders/:orderId');
      expect(failure.errors.map((error) => error.route)).toEqual([
        '/users/:userId/orders/:orderId',
      ]);
      expect(JSON.stringify(failure.errors)).not.toContain('s3cret');
    });
  });
});

describe('which routes the plugin covers', () => {
  const failingAt = (url: string): FastifyPluginCallback => {
    return (child, _options, done) => {
      child.get(url, fail);
      done();
    };
  };

  /** Asks for each path: the route on its span, and the routes of the errors reported. */
  function routesOf(app: FastifyInstance, paths: string[]): Promise<Record<string, unknown>> {
    return serve(app, async (port) => {
      const seen: Record<string, unknown> = {};
      for (const path of paths) {
        const { status, span, errors } = await outcomeOf(port, path);
        expect(status).toBe(500);
        seen[path] = [span?.route, errors.map((error) => error.route)];
      }
      return seen;
    });
  }

  it('registered on the root instance: its routes and those of the plugins after it', async () => {
    const app = appWithPlugin();
    app.get('/root/:id', fail);
    app.register(failingAt('/:id'), { prefix: '/child' });
    expect(await routesOf(app, ['/root/1', '/child/1'])).toEqual({
      '/root/1': ['/root/:id', ['/root/:id']],
      '/child/1': ['/child/:id', ['/child/:id']],
    });
  });

  it('registered inside a plugin: the routes of that plugin and of the plugins in it', async () => {
    const app = fastify();
    app.get('/root/:id', fail);
    app.register(
      (child, _options, done) => {
        child.register(pharnNodeDiagnosticsPlugin);
        child.get('/:id', fail);
        child.register(failingAt('/:id'), { prefix: '/grandchild' });
        done();
      },
      { prefix: '/child' },
    );
    app.register(failingAt('/:id'), { prefix: '/sibling' });
    expect(
      await routesOf(app, ['/root/1', '/child/1', '/child/grandchild/1', '/sibling/1']),
    ).toEqual({
      '/root/1': [undefined, []],
      '/child/1': ['/child/:id', ['/child/:id']],
      '/child/grandchild/1': ['/child/grandchild/:id', ['/child/grandchild/:id']],
      '/sibling/1': [undefined, []],
    });
  });

  // Fastify adds a hook to the plugins it has already loaded too.
  it('registered after another plugin and a route: both are covered', async () => {
    const app = fastify();
    await app.register(failingAt('/:id'), { prefix: '/earlier' });
    app.get('/root/:id', fail);
    app.register(pharnNodeDiagnosticsPlugin);
    app.register(failingAt('/:id'), { prefix: '/later' });
    expect(await routesOf(app, ['/earlier/1', '/root/1', '/later/1'])).toEqual({
      '/earlier/1': ['/earlier/:id', ['/earlier/:id']],
      '/root/1': ['/root/:id', ['/root/:id']],
      '/later/1': ['/later/:id', ['/later/:id']],
    });
  });

  // Hooks run in the order they were added, and a hook that answers ends the request.
  for (const [order, route] of [
    ['after', '/users/:id'],
    ['before', undefined],
  ] as const) {
    it(`a request answered by an onRequest hook added ${order} the plugin: ${route ?? 'no route'}`, async () => {
      const app = fastify();
      if (order === 'after') {
        app.register(pharnNodeDiagnosticsPlugin);
      }
      app.addHook('onRequest', async (_request, reply) => reply.code(401).send('no'));
      if (order === 'before') {
        app.register(pharnNodeDiagnosticsPlugin);
      }
      app.get('/users/:id', ok);
      const { status, span, errors } = await run(app, '/users/s3cret');
      expect(status).toBe(401);
      expect(span?.route).toBe(route);
      expect(errors).toEqual([]);
    });
  }
});
