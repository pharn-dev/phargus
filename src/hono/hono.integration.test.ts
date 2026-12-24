import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createAdaptorServer, type HttpBindings } from '@hono/node-server';
import { Hono, type ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import { afterAll, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createHandledErrorRecorder, setCaptureErrorSink } from '../agent/capture-error.js';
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
import { errorHandler } from './index.js';

// The handler on a real Hono 5 app served by `@hono/node-server`, with the agent's tracer and error
// recorder running in this process. What Hono matches and when is pinned here, not assumed.

const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
let written: ErrorRecord[] = [];

beforeEach(() => {
  consoleError.mockClear();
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
});

afterAll(() => {
  setCaptureErrorSink(undefined);
  setRecordRouteSink(undefined);
  disable();
  drainSpans();
  consoleError.mockRestore();
});

type Answer = { status: number | undefined; headers: IncomingHttpHeaders; body: string };
type Outcome = { answer: Answer; span: TraceSpan | undefined; errors: ErrorRecord[] };

function get(port: number, path: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: { ...res.headers, date: '' }, body });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** One GET to `app` on a server of its own: the answer, its span, and the errors recorded. */
async function run(app: Pick<Hono, 'fetch'>, path: string): Promise<Outcome> {
  drainSpans();
  written = [];
  const server = createAdaptorServer({ fetch: app.fetch });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const answer = await get((server.address() as AddressInfo).port, path);
    // The client can see the end of a response a tick before the server's finish event.
    await delay(10);
    return { answer, span: drainSpans().spans[0], errors: written };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** One handled error of this request, and the same route on the error and the span. */
function expectOneError({ span, errors }: Outcome, route: string | undefined): void {
  expect(errors).toHaveLength(1);
  expect(errors[0]?.origin).toBe('handled');
  expect(errors[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(errors[0]?.traceId).toBe(span?.traceId);
  expect([errors[0]?.route, span?.route]).toEqual([route, route]);
}

const fail = (): never => {
  throw new TypeError('failed');
};

describe('AC-1: a handler error appears once, with origin handled and the route template', () => {
  const failing = {
    'a synchronous throw': fail,
    'a rejected promise': async (): Promise<never> => {
      await Promise.resolve();
      return fail();
    },
  };
  for (const [name, handler] of Object.entries(failing)) {
    it(name, async () => {
      const app = new Hono().get('/posts/:id', handler);
      app.onError(errorHandler(routePath));
      const outcome = await run(app, '/posts/42');
      expect(outcome.answer.status).toBe(500);
      expectOneError(outcome, '/posts/:id');
      expect(outcome.errors[0]?.class).toBe('TypeError');
    });
  }

  it('without a node:http request (app.request()) it is one error without a trace or route', async () => {
    const app = new Hono().get('/posts/:id', fail);
    app.onError(errorHandler(routePath));
    expect((await app.request('/posts/42')).status).toBe(500);
    expect(written).toHaveLength(1);
    expect(written[0]).not.toHaveProperty('traceId');
    expect(written[0]).not.toHaveProperty('route');
  });
});

describe('AC-2: the HTTP response is the same with and without the integration', () => {
  const own: ErrorHandler = async (error, c) => {
    await Promise.resolve();
    return c.json({ name: error.name }, 418);
  };
  // An error with a 4xx status is the client's: the integrations leave it out (`captureRequestError`).
  const cases: {
    name: string;
    thrown: () => Error;
    handler?: ErrorHandler;
    status: number;
    reported?: false;
  }[] = [
    { name: 'an error', thrown: () => new TypeError('failed'), status: 500 },
    {
      name: 'an HTTPException with a 4xx status, which is not reported',
      thrown: () => new HTTPException(401, { message: 'no token' }),
      status: 401,
      reported: false,
    },
    {
      name: 'an HTTPException with a 5xx status',
      thrown: () => new HTTPException(503, { message: 'down' }),
      status: 503,
    },
    {
      name: 'an HTTPException with a response of its own and a 4xx status, which is not reported',
      thrown: () =>
        new HTTPException(403, { res: new Response('{}', { headers: { 'x-own': '1' } }) }),
      status: 403,
      reported: false,
    },
    { name: "the app's own handler", thrown: () => new Error('failed'), handler: own, status: 418 },
  ];
  for (const { name, thrown, handler, status, reported } of cases) {
    it(name, async () => {
      const build = (): Hono => {
        const app = new Hono();
        app.get('/posts/:id', (c) => {
          c.header('x-request-id', '7');
          throw thrown();
        });
        return app;
      };
      const plain = build();
      if (handler !== undefined) {
        plain.onError(handler);
      }
      const expected = await run(plain, '/posts/42');
      const logged = consoleError.mock.calls.splice(0);
      const app = build();
      app.onError(errorHandler(routePath, handler));
      const outcome = await run(app, '/posts/42');
      expect(outcome.answer).toEqual(expected.answer);
      expect(outcome.answer.status).toBe(status);
      expect(consoleError.mock.calls).toEqual(logged);
      expect(expected.errors).toEqual([]);
      if (reported === false) {
        expect(outcome.errors).toEqual([]);
      } else {
        expectOneError(outcome, '/posts/:id');
      }
    });
  }
});

describe('AC-3: a middleware pattern is not taken for the route', () => {
  /** An app with middleware on `/api/*` that fails before or after the handler, or not at all. */
  function app(failsWhen: 'before' | 'after' | 'never'): Hono {
    const api = new Hono();
    api.use('/api/*', async (_c, next) => {
      if (failsWhen === 'before') fail();
      await next();
      if (failsWhen === 'after') fail();
    });
    api.onError(errorHandler(routePath));
    return api;
  }

  it("the handler's error has the handler's template", async () => {
    expectOneError(
      await run(app('never').get('/api/posts/:id', fail), '/api/posts/42'),
      '/api/posts/:id',
    );
  });

  it('so it does when a catch-all route is registered after it', async () => {
    const api = app('never').get('/api/posts/:id', fail);
    api.get('*', (c) => c.text('spa'));
    expectOneError(await run(api, '/api/posts/42'), '/api/posts/:id');
  });

  it('so it does when middleware on a pattern without a star ran before it', async () => {
    const api = app('never');
    api.use('/api/:kind/:id', async (_c, next) => {
      await next();
    });
    api.get('/api/posts/:id', fail);
    expectOneError(await run(api, '/api/posts/42'), '/api/posts/:id');
  });

  for (const when of ['before', 'after'] as const) {
    it(`the middleware's own error, thrown ${when} the handler, has the handler's template`, async () => {
      const api = app(when).get('/api/posts/:id', (c) => c.text('ok'));
      expectOneError(await run(api, '/api/posts/42'), '/api/posts/:id');
    });
  }

  it("the middleware's error has the template of the first matching route, not of a later one", async () => {
    const api = app('before').get('/api/users/me', (c) => c.text('me'));
    api.get('/api/users/:id', (c) => c.text('user'));
    expectOneError(await run(api, '/api/users/me'), '/api/users/me');
  });

  it("the middleware's error has the handler's template when a catch-all route is registered last", async () => {
    const api = app('before').get('/api/posts/:id', (c) => c.text('ok'));
    api.get('*', (c) => c.text('spa'));
    expectOneError(await run(api, '/api/posts/42'), '/api/posts/:id');
  });

  it("the middleware's error has no route when routePath ignores the index, as before Hono 4.9.9", async () => {
    const api = app('before').get('/api/posts/:id', (c) => c.text('ok'));
    api.onError(errorHandler((c: Parameters<typeof routePath>[0]) => routePath(c)));
    expectOneError(await run(api, '/api/posts/42'), undefined);
  });

  it('an error of a route declared with a wildcard has no route', async () => {
    expectOneError(await run(app('never').get('/files/*', fail), '/files/s3cret'), undefined);
  });

  it('an error on a path no route matches has no route', async () => {
    expectOneError(await run(app('before'), '/api/s3cret'), undefined);
  });
});

describe('AC-4: the template is exposed, the raw path never is', () => {
  it('a mounted sub-app gives the whole declared pattern, and no text of the request', async () => {
    const orders = new Hono().get('/orders/:orderId', (c) => {
      throw new Error(`order ${c.req.param('orderId')} failed`);
    });
    const app = new Hono().route('/users/:userId', orders);
    app.onError(errorHandler(routePath));
    const outcome = await run(app, '/users/s3cret/orders/s3cret?token=s3cret');
    expectOneError(outcome, '/users/:userId/orders/:orderId');
    expect(JSON.stringify(outcome.errors)).not.toContain('s3cret');
  });
});

it("fits app.onError, and keeps the types of the app's own handler", () => {
  type Env = { Bindings: HttpBindings; Variables: { user: { id: number } } };
  const app = new Hono<Env>();
  app.onError(errorHandler(routePath));
  app.onError(
    errorHandler(routePath, (error, c) => {
      expectTypeOf(c.get('user')).toEqualTypeOf<{ id: number }>();
      return 'getResponse' in error ? error.getResponse() : c.text('failed', 500);
    }),
  );
});
