import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  captureError,
  createHandledErrorRecorder,
  setCaptureErrorSink,
} from '../agent/capture-error.js';
import { setCurrentRoute } from '../agent/context.js';
import type { ErrorRecord } from '../agent/error-record.js';
import { disable, drainSpans, enable } from '../agent/http-tracing.js';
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
  setCaptureErrorSink((error) => {
    recorder.record(error);
  });
  setRecordRouteSink(setCurrentRoute);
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

function send(port: number, method: string, path: string): Promise<Answer> {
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
    req.end();
  });
}

type Outcome = Answer & { span: TraceSpan | undefined; errors: ErrorRecord[] };

/** One request to `app` on a server of its own: the answer, its span, and the errors recorded. */
async function run(app: Express, path: string, method = 'GET'): Promise<Outcome> {
  drainSpans();
  written = [];
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const answer = await send((server.address() as AddressInfo).port, method, path);
    // The client can see the end of a response a tick before the server's finish event.
    await delay(10);
    const { spans } = drainSpans();
    expect(spans.length).toBeLessThanOrEqual(1);
    return { ...answer, span: spans[0], errors: written };
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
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

  function expectOneError({ status, span, errors }: Outcome): void {
    expect(status).toBe(500);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ origin: 'handled', class: 'TypeError', route: '/users/:id' });
    expect(span).toMatchObject({ statusCode: 500, path: '/users/s3cret', route: '/users/:id' });
    expect(errors[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(errors[0]?.traceId).toBe(span?.traceId);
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
