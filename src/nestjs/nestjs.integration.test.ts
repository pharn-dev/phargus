import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Body,
  Catch,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  InternalServerErrorException,
  Module,
  Post,
  VersioningType,
  type ArgumentsHost,
  type ExceptionFilter,
  type INestApplication,
  type MiddlewareConsumer,
} from '@nestjs/common';
import { BaseExceptionFilter, NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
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
import { exceptionFilter } from './index.js';

// The filter on real NestJS 12 apps, on the Express and the Fastify adapter, with the agent's tracer
// and error recorder running in this process. What Nest passes to a filter is pinned here, not assumed.

let written: ErrorRecord[] = [];

beforeEach(() => {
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
});

type Answer = { status: number | undefined; headers: IncomingHttpHeaders; body: string };
type Outcome = { answer: Answer; span: TraceSpan | undefined; errors: ErrorRecord[] };
type App = {
  /** Answers `GET /users/:id` and `POST /users`. */
  handler: () => unknown;
  middleware?: () => void;
  setUp?: (app: INestApplication) => void;
};

/** One request, a `GET` or a `POST` of `json`, to an app of its own. */
async function run(
  adapter: ExpressAdapter | FastifyAdapter,
  { handler, middleware, setUp }: App,
  path: string,
  json?: string,
): Promise<Outcome> {
  // A method each: Nest keeps a route's path and method on the function that handles it.
  class UsersController {
    find(): unknown {
      return handler();
    }
    create(): unknown {
      return handler();
    }
  }
  class AppModule {
    configure(consumer: MiddlewareConsumer): void {
      const use = (_req: unknown, _res: unknown, next: () => void): void => {
        middleware?.();
        next();
      };
      consumer.apply(use).forRoutes('*');
    }
  }
  // Decorators called as functions: Vitest and Node do not compile Nest's decorator syntax.
  const routes = UsersController.prototype;
  Get(':id')(routes, 'find', { value: routes.find });
  Post()(routes, 'create', { value: routes.create });
  Body()(routes, 'create', 0);
  Controller('users')(UsersController);
  Module({ controllers: [UsersController] })(AppModule);
  const app = await NestFactory.create(AppModule, adapter, { logger: false, abortOnError: false });
  try {
    setUp?.(app);
    await app.listen(0, '127.0.0.1');
    drainSpans();
    written = [];
    const { port } = (app.getHttpServer() as Server).address() as AddressInfo;
    const answer = await send(port, path, json);
    // The client can see the end of a response a tick before the server's finish event.
    await delay(10);
    return { answer, span: drainSpans().spans[0], errors: written };
  } finally {
    await app.close();
  }
}

function send(port: number, path: string, json?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const method = json === undefined ? 'GET' : 'POST';
    const headers = { 'content-type': 'application/json' };
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers, agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: { ...res.headers, date: '' }, body });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(json);
  });
}

/** The documented way to register the filter, around Nest's default one. */
function report(app: INestApplication): void {
  app.useGlobalFilters(exceptionFilter(new BaseExceptionFilter(app.getHttpAdapter())));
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

type Reply = { status(code: number): { send(body: string): unknown } };

/** An app's filter for some exceptions only, as in Nest's documentation. */
class HttpExceptionFilter implements ExceptionFilter<HttpException> {
  catch(exception: HttpException, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<Reply>();
    reply.status(exception.getStatus()).send('from the app');
  }
}
Catch(HttpException)(HttpExceptionFilter);

/** An app's filter for every exception. */
class AllExceptionsFilter implements ExceptionFilter {
  catch(_exception: unknown, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Reply>().status(418).send('teapot');
  }
}
Catch()(AllExceptionsFilter);

const ADAPTERS = { Express: () => new ExpressAdapter(), Fastify: () => new FastifyAdapter() };

for (const [name, adapter] of Object.entries(ADAPTERS)) {
  describe(`AC-1: a handler error appears once, with its route template (${name})`, () => {
    it('a synchronous throw', async () => {
      const outcome = await run(adapter(), { handler: fail, setUp: report }, '/users/42');
      expect(outcome.answer.status).toBe(500);
      expectOneError(outcome, '/users/:id');
      expect(outcome.errors[0]?.class).toBe('TypeError');
    });

    it('a rejected promise', async () => {
      const handler = () => Promise.reject(new TypeError('failed'));
      expectOneError(await run(adapter(), { handler, setUp: report }, '/users/42'), '/users/:id');
    });

    it('the template has the global prefix and the version', async () => {
      const setUp = (app: INestApplication): void => {
        app.setGlobalPrefix('api');
        app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
        report(app);
      };
      const outcome = await run(adapter(), { handler: fail, setUp }, '/api/v1/users/42');
      expectOneError(outcome, '/api/v1/users/:id');
    });

    it('an error of a middleware has the trace of its request, and no route', async () => {
      const app = { handler: () => 'ok', middleware: fail, setUp: report };
      expectOneError(await run(adapter(), app, '/users/42'), undefined);
    });

    it('an exception with a 4xx status is left out, and its span has the route', async () => {
      const handler = (): never => {
        throw new ForbiddenException();
      };
      const { errors, span } = await run(adapter(), { handler, setUp: report }, '/users/42');
      expect(errors).toEqual([]);
      expect(span).toMatchObject({ statusCode: 403, route: '/users/:id' });
    });
  });

  describe(`AC-2: the HTTP response is the same with and without the filter (${name})`, () => {
    const throws = (error: unknown) => (): never => {
      throw error;
    };
    const cases: [string, unknown, number, string, string?][] = [
      ['an error', new TypeError('failed'), 500, '/users/42'],
      ['a thrown string', 'failed', 500, '/users/42'],
      ['a 503 exception', new HttpException('down', 503), 503, '/users/42'],
      ['a 403 with a body of its own', new HttpException({ why: 'no' }, 403), 403, '/users/42'],
      ['a body that cannot be parsed', new Error('not reached'), 400, '/users', '{'],
      ['a path no route matches', new Error('not reached'), 404, '/nowhere/42'],
    ];
    for (const [title, error, status, path, json] of cases) {
      it(title, async () => {
        const handler = throws(error);
        const expected = await run(adapter(), { handler }, path, json);
        const outcome = await run(adapter(), { handler, setUp: report }, path, json);
        expect(expected.answer.status).toBe(status);
        expect(outcome.answer).toEqual(expected.answer);
      });
    }

    it("the app's own filter for every exception answers, and the error is reported", async () => {
      const setUp = (app: INestApplication): void => {
        app.useGlobalFilters(exceptionFilter(new AllExceptionsFilter()));
      };
      const outcome = await run(adapter(), { handler: fail, setUp }, '/users/42');
      expect(outcome.answer).toMatchObject({ status: 418, body: 'teapot' });
      expectOneError(outcome, '/users/:id');
    });

    it("the app's own filter for some exceptions still gets only those", async () => {
      const setUp = (app: INestApplication): void => {
        report(app);
        app.useGlobalFilters(exceptionFilter(new HttpExceptionFilter()));
      };
      const other = await run(adapter(), { handler: fail, setUp }, '/users/42');
      expect(other.answer).toMatchObject({
        status: 500,
        body: '{"statusCode":500,"message":"Internal server error"}',
      });
      expectOneError(other, '/users/:id');
      const handler = throws(new InternalServerErrorException());
      const own = await run(adapter(), { handler, setUp }, '/users/42');
      expect(own.answer).toMatchObject({ status: 500, body: 'from the app' });
      expectOneError(own, '/users/:id');
    });
  });

  describe(`AC-3: the template is exposed, the raw path never is (${name})`, () => {
    it('the error has the declared pattern, and no text of the request', async () => {
      const app = { handler: fail, setUp: report };
      const outcome = await run(adapter(), app, '/users/s3cret?token=s3cret');
      expectOneError(outcome, '/users/:id');
      expect(JSON.stringify(outcome.errors)).not.toContain('s3cret');
    });

    for (const prefix of ['', '/api']) {
      it(`a path no route matches has no route, with the global prefix "${prefix}"`, async () => {
        const setUp = (app: INestApplication): void => {
          app.setGlobalPrefix(prefix);
          report(app);
        };
        const path = `${prefix}/nowhere/s3cret`;
        const { answer, span } = await run(adapter(), { handler: fail, setUp }, path);
        expect(answer.status).toBe(404);
        expect(span?.path).toBe(path);
        expect(span).not.toHaveProperty('route');
      });
    }
  });
}

it('outside HTTP it reports the error without a request, and passes on what the filter does', () => {
  const error = new TypeError('failed');
  const host = { getType: () => 'graphql', switchToHttp: () => fail() };
  const filter: { catch(exception: unknown, host: unknown): unknown } = exceptionFilter({
    catch: (exception) => exception,
  });
  expect(filter.catch(error, host)).toBe(error);
  expect(written).toHaveLength(1);
  expect(written[0]).toMatchObject({ origin: 'handled', class: 'TypeError' });
  expect(written[0]).not.toHaveProperty('route');
});
