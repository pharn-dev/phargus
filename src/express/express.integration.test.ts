import { EventEmitter, once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  captureError,
  createHandledErrorRecorder,
  setCaptureErrorSink,
} from '../agent/capture-error.js';
import { currentTrace, runWithTrace, type TraceStore } from '../agent/context.js';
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
import { errorMiddleware, requestMiddleware } from './index.js';

// The two middlewares on a real Express 5 app, with the agent's tracer and error recorder running in
// this process. What Express does with `req.route` is pinned here, not assumed.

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

/** An app that keeps Express's own error log quiet. */
function quietApp(): Express {
  const app = express();
  app.set('env', 'test');
  return app;
}

type Answer = { status: number; body: string };

function send(port: number, method: string, path: string, content?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(content);
  });
}

/** Runs `use` with the port of a server of `app`, then closes it. */
async function serve<T>(app: Express, use: (port: number) => Promise<T>): Promise<T> {
  drainSpans();
  written = [];
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await use((server.address() as AddressInfo).port);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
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

/** One request to `app` on a server of its own: the answer, its span, and the errors recorded. */
function run(app: Express, path: string, method = 'GET', content?: string): Promise<Outcome> {
  return serve(app, async (port) => {
    const answer = await send(port, method, path, content);
    // The client can see the end of a response a tick before the server's finish event.
    await delay(10);
    const { spans } = drainSpans();
    expect(spans.length).toBeLessThanOrEqual(1);
    return { ...answer, span: spans[0], errors: written };
  });
}

beforeEach(startAgent);
afterAll(stopAgent);

const ok = (_req: Request, res: Response): void => {
  res.send('ok');
};

describe('AC-a: a route error is reported once, with its route template and trace id', () => {
  const failing: Record<string, (req: Request, res: Response, next: NextFunction) => unknown> = {
    'a synchronous throw': () => {
      throw new TypeError('failed');
    },
    'a rejected promise': async () => {
      await Promise.resolve();
      throw new TypeError('failed');
    },
    'next(err)': (_req, _res, next) => {
      next(new TypeError('failed'));
    },
  };

  function appWith(handler: (typeof failing)[string]): Express {
    const app = quietApp();
    app.use(requestMiddleware);
    app.get('/users/:id', handler);
    return app;
  }

  function expectOneError({ status, span, errors }: Outcome, expected = 500): void {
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
  }

  /** `handlers` answer `expected`, the same as without the middlewares, and no error is recorded. */
  async function expectNoError(
    handlers: RequestHandler[],
    expected: number,
    content?: string,
  ): Promise<void> {
    const plain = quietApp();
    plain.post('/users/:id', ...handlers);
    const app = quietApp();
    app.use(requestMiddleware);
    app.post('/users/:id', ...handlers);
    app.use(errorMiddleware);
    const { body } = await run(plain, '/users/s3cret', 'POST', content);
    const { span, errors, ...answer } = await run(app, '/users/s3cret', 'POST', content);
    expect(answer).toEqual({ status: expected, body });
    expect(span).toMatchObject({ statusCode: expected, route: '/users/:id' });
    expect(errors).toEqual([]);
  }

  for (const [name, handler] of Object.entries(failing)) {
    it(`${name}: one handled error, and Express still answers 500`, async () => {
      const app = appWith(handler);
      app.use(errorMiddleware);
      expectOneError(await run(app, '/users/s3cret'));
    });
  }

  it('is still one error when errorMiddleware is registered twice', async () => {
    const app = appWith(failing['next(err)'] ?? ok);
    app.use(errorMiddleware);
    app.use(errorMiddleware);
    expectOneError(await run(app, '/users/s3cret'));
  });

  it('is still one error when the app calls captureError with it too', async () => {
    const app = appWith((_req, _res, next) => {
      const error = new TypeError('failed');
      captureError(error);
      next(error);
    });
    app.use(errorMiddleware);
    expectOneError(await run(app, '/users/s3cret'));
  });

  it("passes the same error on to the app's own error middleware, which decides the response", async () => {
    const thrown = new TypeError('failed');
    const app = appWith(() => {
      throw thrown;
    });
    app.use(errorMiddleware);
    let received: unknown;
    app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
      // Express needs the fourth parameter to see an error middleware; this one answers itself.
      void next;
      received = err;
      res.status(418).send('teapot');
    });
    const { status, body, errors, span } = await run(app, '/users/s3cret');
    expect([status, body]).toEqual([418, 'teapot']);
    expect(received).toBe(thrown);
    expect(errors).toHaveLength(1);
    expect(span?.route).toBe('/users/:id');
  });

  it('next(err) with a status of 404 is not reported', async () => {
    const notFound = Object.assign(new TypeError('failed'), { status: 404 });
    await expectNoError([(_req, _res, next) => next(notFound)], 404);
  });

  it('a body express.json() cannot parse (400) is not reported', async () => {
    // `send` sets no content type, so the parser is told to take any.
    await expectNoError([express.json({ type: () => true }), ok], 400, '{"name":');
  });

  it('next(err) with a status of 503 is reported', async () => {
    const app = appWith((_req, _res, next) => {
      next(Object.assign(new TypeError('failed'), { status: 503 }));
    });
    app.use(errorMiddleware);
    expectOneError(await run(app, '/users/s3cret'), 503);
  });

  it('errorMiddleware alone still gives the error and its span the route', async () => {
    const app = quietApp();
    app.get('/users/:id', failing['a synchronous throw'] ?? ok);
    app.use(errorMiddleware);
    expectOneError(await run(app, '/users/s3cret'));
  });

  it('an error before any route matched is recorded without a route', async () => {
    const app = quietApp();
    app.use(requestMiddleware);
    app.use(() => {
      throw new RangeError('early');
    });
    app.get('/users/:id', ok);
    app.use(errorMiddleware);
    const { status, errors, span } = await run(app, '/users/s3cret');
    expect(status).toBe(500);
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toHaveProperty('route');
    expect(errors[0]?.traceId).toBe(span?.traceId);
    expect(span).not.toHaveProperty('route');
  });

  it('with the agent off, both middlewares only pass the request and the error on', async () => {
    stopAgent();
    const app = appWith(failing['a synchronous throw'] ?? ok);
    app.get('/ok/:id', ok);
    app.use(errorMiddleware);
    expect(await run(app, '/ok/1')).toMatchObject({ status: 200, body: 'ok', span: undefined });
    expect(await run(app, '/users/1')).toMatchObject({ status: 500, span: undefined, errors: [] });
  });
});

describe('the middlewares find the trace from the request, in any async context', () => {
  it("an error raised in another request's context has its own request's trace id and route", async () => {
    const bus = new EventEmitter();
    let finishOpener: (() => void) | undefined;
    const app = quietApp();
    app.use(requestMiddleware);
    // Like a pooled connection the first request opened: its events run in that request's context.
    app.get('/opener/:id', (_req, res) => {
      const timer = setInterval(() => bus.emit('data'), 5);
      finishOpener = () => {
        clearInterval(timer);
        res.send('ok');
      };
    });
    app.get('/victim/:name', (_req, _res, next) => {
      bus.once('data', () => {
        next(new TypeError('failed'));
      });
    });
    app.use(errorMiddleware);
    const spans = await serve(app, async (port) => {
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
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ traceId: victim?.traceId, route: '/victim/:name' });
  });

  /** An app whose upload route fails from the body's `end` listener, outside the request's context. */
  function uploadApp(report: (error: Error) => void = () => {}): Express {
    const app = quietApp();
    app.use(requestMiddleware);
    app.post('/upload/:id', (req, _res, next) => {
      req.on('end', () => {
        const error = new TypeError('failed');
        report(error);
        next(error);
      });
      req.resume();
    });
    app.use(errorMiddleware);
    return app;
  }

  for (const times of [1, 2]) {
    it(`an error from a request's 'end' listener is one line, with errorMiddleware registered ${String(times)}x`, async () => {
      const app = uploadApp();
      if (times === 2) {
        app.use(errorMiddleware);
      }
      const { status, span, errors } = await run(app, '/upload/7', 'POST', 'body');
      expect(status).toBe(500);
      expect(span?.route).toBe('/upload/:id');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ traceId: span?.traceId, route: '/upload/:id' });
    });
  }

  it("the app's own captureError in such a listener is a second line, without the request's trace", async () => {
    const { span, errors } = await run(uploadApp(captureError), '/upload/7', 'POST', 'body');
    expect(errors).toHaveLength(2);
    expect(errors[0]).not.toHaveProperty('traceId');
    expect(errors[0]).not.toHaveProperty('route');
    expect(errors[1]).toMatchObject({ traceId: span?.traceId, route: '/upload/:id' });
  });

  it('requestMiddleware after a body reader still records the route', async () => {
    const app = quietApp();
    app.use((req, _res, next) => {
      req.on('end', () => {
        next();
      });
      req.resume();
    });
    app.use(requestMiddleware);
    app.post('/upload/:id', ok);
    const { status, span } = await run(app, '/upload/7', 'POST', 'body');
    expect(status).toBe(200);
    expect(span?.route).toBe('/upload/:id');
  });

  it('an app that runs inside runWithTrace keeps the trace id and route of the request', async () => {
    const app = quietApp();
    app.use(requestMiddleware);
    app.get('/users/:id', () => {
      throw new TypeError('failed');
    });
    app.use(errorMiddleware);
    const outer = quietApp();
    outer.use((req, res, next) => {
      runWithTrace(() => {
        app(req, res, next);
      });
    });
    const { span, errors } = await run(outer, '/users/s3cret');
    expect(span?.route).toBe('/users/:id');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ traceId: span?.traceId, route: '/users/:id' });
  });

  for (const aborted of [false, true]) {
    const how = aborted ? 'the client aborted' : 'the response finished';
    it(`an error thrown after ${how} keeps its route, and the trace does not keep the request`, async () => {
      let store: TraceStore | undefined;
      const app = quietApp();
      app.use(requestMiddleware);
      app.get('/late/:id', async (_req, res) => {
        store = currentTrace();
        const closed = once(res, 'close');
        if (!aborted) {
          res.send('ok');
        }
        await closed;
        throw new TypeError('late');
      });
      app.use(errorMiddleware);
      const span = await serve(app, async (port) => {
        const client = httpRequest({ host: '127.0.0.1', port, path: '/late/7', agent: false });
        // An aborted request ends in an error on the client.
        client.on('error', () => {});
        client.on('response', (res) => res.resume());
        client.end();
        await until(() => store !== undefined, 'the handler ran');
        if (aborted) {
          client.destroy();
        }
        await until(() => written.length > 0, 'the late error was reported');
        return drainSpans().spans[0];
      });
      expect(span?.aborted).toBe(aborted ? true : undefined);
      expect(span?.route).toBe('/late/:id');
      expect(store?.route).toBe('/late/:id');
      expect(written).toHaveLength(1);
      expect(written[0]).toMatchObject({ traceId: span?.traceId, route: '/late/:id' });
    });
  }
});

describe('AC-b: the route is the declared pattern, never text of the request', () => {
  type Case = {
    name: string;
    routes: (app: Express) => void;
    path: string;
    method?: string;
    status?: number;
    route: string | undefined;
  };

  const mount = (prefix: string | RegExp, routes: (router: express.Router) => void) => {
    return (app: Express): void => {
      const router = express.Router({ mergeParams: true });
      routes(router);
      app.use(prefix, router);
    };
  };

  const CASES: Case[] = [
    {
      name: 'a route on the app',
      routes: (app) => app.get('/users/:id', ok),
      path: '/users/s3cret?token=s3cret',
      route: '/users/:id',
    },
    {
      name: 'a mounted router: its mount path is left out',
      routes: mount('/users', (router) => router.get('/:id', ok)),
      path: '/users/s3cret',
      route: '/:id',
    },
    {
      name: 'a router mounted under a parameter',
      routes: mount('/users/:userId', (router) => router.get('/orders/:orderId', ok)),
      path: '/users/s3cret/orders/s3cret',
      route: '/orders/:orderId',
    },
    {
      name: 'a router mounted under a regular expression',
      routes: mount(/^\/t-[^/]+/, (router) => router.get('/orders/:orderId', ok)),
      path: '/t-s3cret/orders/s3cret',
      route: '/orders/:orderId',
    },
    {
      name: 'nested routers: the innermost pattern',
      routes: mount('/a/:a', (outer) => {
        const inner = express.Router();
        inner.get('/c/:c', ok);
        outer.use('/b/:b', inner);
      }),
      path: '/a/s3cret/b/s3cret/c/s3cret',
      route: '/c/:c',
    },
    {
      name: 'a mounted sub-app',
      routes: (app) => {
        const sub = quietApp();
        sub.get('/items/:item', ok);
        app.use('/tenants/:tenant', sub);
      },
      path: '/tenants/s3cret/items/s3cret',
      route: '/items/:item',
    },
    {
      name: "a mounted router's own root",
      routes: mount('/users/:id', (router) => router.get('/', ok)),
      path: '/users/s3cret',
      route: '/',
    },
    {
      name: "a mounted router's root declared as an empty path",
      routes: mount('/users/:id', (router) => router.get('', ok)),
      path: '/users/s3cret',
      route: '/',
    },
    {
      name: 'an array of paths: all of them',
      routes: (app) => app.get(['/a', '/b/:id'], ok),
      path: '/b/s3cret',
      route: '/a,/b/:id',
    },
    {
      name: 'a regular expression: its source text',
      routes: (app) => app.get(/^\/fly\/(.*)$/, ok),
      path: '/fly/s3cret',
      route: String(/^\/fly\/(.*)$/),
    },
    {
      name: 'a wildcard',
      routes: (app) => app.get('/files/*rest', ok),
      path: '/files/s3cret/s3cret',
      route: '/files/*rest',
    },
    {
      name: 'a 404',
      routes: (app) => app.get('/users/:id', ok),
      path: '/s3cret',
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
      name: 'a HEAD request to a path with a POST route only',
      routes: (app) => app.post('/users/:id', ok),
      path: '/users/s3cret',
      method: 'HEAD',
      status: 404,
      route: '/users/:id',
    },
    {
      name: 'an app.use handler',
      routes: (app) => app.use('/files', ok),
      path: '/files/s3cret',
      route: undefined,
    },
    {
      name: 'express.static',
      routes: (app) => app.use('/src', express.static(import.meta.dirname)),
      path: '/src/index.ts',
      route: undefined,
    },
    {
      name: 'the automatic OPTIONS answer',
      routes: (app) => app.get('/users/:id', ok),
      path: '/users/s3cret',
      method: 'OPTIONS',
      route: undefined,
    },
    {
      name: 'the automatic HEAD answer',
      routes: (app) => app.get('/users/:id', ok),
      path: '/users/s3cret',
      method: 'HEAD',
      route: '/users/:id',
    },
    {
      name: 'a route that called next(), then another route: the last one matched',
      routes: (app) => {
        app.get('/users/:first', (_req, _res, next) => {
          next();
        });
        app.get('/users/:second', ok);
      },
      path: '/users/s3cret',
      route: '/users/:second',
    },
    {
      name: 'a route that called next(), then no other: still the matched route',
      routes: (app) =>
        app.get('/users/:id', (_req, _res, next) => {
          next();
        }),
      path: '/users/s3cret',
      status: 404,
      route: '/users/:id',
    },
  ];

  for (const { name, routes, path, method, status = 200, route } of CASES) {
    it(`${name}: ${route ?? 'no route'}`, async () => {
      const app = quietApp();
      app.use(requestMiddleware);
      routes(app);
      app.use(errorMiddleware);
      const outcome = await run(app, path, method);
      expect(outcome.status).toBe(status);
      expect(outcome.span).toBeDefined();
      expect(outcome.span?.route).toBe(route);
      expect(Object.hasOwn(outcome.span ?? {}, 'route')).toBe(route !== undefined);
      expect(outcome.span?.route ?? '').not.toContain('s3cret');
      expect(outcome.errors).toEqual([]);
    });
  }

  it('a route path that is not a string, a regular expression or an array of them is no route', async () => {
    for (const declared of [{}, null, 42, ['/a', {}]]) {
      const app = quietApp();
      app.use(requestMiddleware);
      app.use((req, res) => {
        (req as { route: unknown }).route = { path: declared };
        res.send('ok');
      });
      const { status, span } = await run(app, '/users/s3cret');
      expect(status).toBe(200);
      expect(span).toBeDefined();
      expect(span, JSON.stringify(declared)).not.toHaveProperty('route');
    }
  });

  it('an error inside a mounted router carries the same route as a success there', async () => {
    const app = quietApp();
    app.use(requestMiddleware);
    mount('/users/:userId', (router) => {
      router.get('/orders/:orderId', (req, res) => {
        if (req.query['fail'] === '1') {
          throw new Error(`order ${String(req.params['orderId'])} failed`);
        }
        res.send('ok');
      });
    })(app);
    app.use(errorMiddleware);
    const success = await run(app, '/users/s3cret/orders/s3cret');
    const failure = await run(app, '/users/s3cret/orders/s3cret?fail=1');
    expect([success.status, failure.status]).toEqual([200, 500]);
    expect(success.span?.route).toBe('/orders/:orderId');
    expect(failure.span?.route).toBe('/orders/:orderId');
    expect(failure.errors.map((error) => error.route)).toEqual(['/orders/:orderId']);
    expect(JSON.stringify(failure.errors)).not.toContain('s3cret');
  });
});
