import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runWithTrace, setCurrentRoute } from './context.js';
import {
  DEFAULT_SPAN_BUFFER_SIZE,
  disable,
  drainSpans,
  enable,
  setSpanBufferSize,
} from './http-tracing.js';
import { recordRoute, setRecordRouteSink } from './record-route.js';
import type { TraceSpan } from './span-buffer.js';

// The route template on a span, with a plain node:http server: no framework is involved, the
// handlers call `recordRoute` themselves.

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server | undefined;
let port = 0;
let handler: Handler = (_req, res) => {
  res.end();
};

/** One GET; settles when the response ends or the request fails (an aborted one). */
function get(path: string): Promise<void> {
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      res.resume();
      res.on('end', resolve);
      res.on('error', () => resolve());
    });
    req.on('error', () => resolve());
    req.end();
  });
}

/** The next `count` spans, by path. */
async function nextSpans(count: number): Promise<Map<string, TraceSpan>> {
  const spans: TraceSpan[] = [];
  for (let i = 0; i < 300 && spans.length < count; i += 1) {
    await delay(10);
    spans.push(...drainSpans().spans);
  }
  expect(spans).toHaveLength(count);
  return new Map(spans.map((span) => [span.path, span]));
}

beforeAll(async () => {
  enable();
  setRecordRouteSink(setCurrentRoute);
  const s = createServer((req, res) => {
    handler(req, res);
  });
  server = s;
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  port = (s.address() as AddressInfo).port;
});

beforeEach(() => {
  drainSpans();
});

afterAll(async () => {
  setRecordRouteSink(undefined);
  disable();
  setSpanBufferSize(DEFAULT_SPAN_BUFFER_SIZE);
  drainSpans();
  const s = server;
  if (s) {
    s.closeAllConnections();
    await new Promise<void>((resolve, reject) => s.close((err) => (err ? reject(err) : resolve())));
  }
});

describe('agent HTTP tracing — route template on spans (CORE-1135)', () => {
  it('a span carries the route its handler recorded, read when the response finishes', async () => {
    handler = (_req, res) => {
      let matched: string | undefined;
      recordRoute(() => matched);
      setImmediate(() => {
        matched = '/users/:id';
        res.end('ok');
      });
    };
    await get('/users/42');
    const span = (await nextSpans(1)).get('/users/42');
    expect(span?.route).toBe('/users/:id');
    expect(span?.statusCode).toBe(200);
  });

  it('an aborted request keeps its route', async () => {
    handler = (_req, res) => {
      recordRoute(() => '/slow/:id');
      setImmediate(() => res.destroy());
    };
    await get('/slow/7');
    const span = (await nextSpans(1)).get('/slow/7');
    expect(span?.aborted).toBe(true);
    expect(span?.route).toBe('/slow/:id');
  });

  it('a span has no route key when none was recorded', async () => {
    handler = (_req, res) => {
      res.end('ok');
    };
    await get('/plain');
    const span = (await nextSpans(1)).get('/plain');
    expect(span).toBeDefined();
    expect(Object.hasOwn(span ?? {}, 'route')).toBe(false);
  });

  it('concurrent requests keep their own routes', async () => {
    const waiting: (() => void)[] = [];
    handler = (req, res) => {
      const kind = (req.url ?? '').split('/')[1] ?? '';
      recordRoute(() => `/${kind}/:id`);
      waiting.push(() => res.end('ok'));
      // Answer in reverse order once every request is in flight.
      if (waiting.length === 3) {
        waiting.reverse().forEach((finish) => finish());
      }
    };
    await Promise.all([get('/a/1'), get('/b/2'), get('/c/3')]);
    const spans = await nextSpans(3);
    expect(spans.get('/a/1')?.route).toBe('/a/:id');
    expect(spans.get('/b/2')?.route).toBe('/b/:id');
    expect(spans.get('/c/3')?.route).toBe('/c/:id');
  });

  it('a route recorded inside a nested runWithTrace belongs to that trace, not to the span', async () => {
    handler = (_req, res) => {
      runWithTrace(() => {
        recordRoute(() => '/nested/:id');
      });
      res.end('ok');
    };
    await get('/outer');
    const span = (await nextSpans(1)).get('/outer');
    expect(Object.hasOwn(span ?? {}, 'route')).toBe(false);
  });

  it('a buffered span keeps its route when setSpanBufferSize() moves it', async () => {
    handler = (_req, res) => {
      recordRoute(() => '/moved/:id');
      // `finish` runs after the span is buffered.
      res.on('finish', () => setSpanBufferSize(DEFAULT_SPAN_BUFFER_SIZE / 2));
      res.end('ok');
    };
    await get('/moved/1');
    expect((await nextSpans(1)).get('/moved/1')?.route).toBe('/moved/:id');
  });
});
