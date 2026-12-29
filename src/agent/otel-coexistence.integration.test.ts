import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, RUN_TIMEOUT_MS, tempDir } from '../../test/support.js';

// CORE-1133: the built agent beside a real OpenTelemetry SDK that instruments `node:http`.

afterAll(cleanup, 60_000);

const dir = tempDir('pharn-node-diagnostics-otel-');
const AGENT = join(repoRoot, 'dist', 'cjs', 'agent', 'auto.js');
const OTEL_SDK = join(repoRoot, 'src', 'agent', 'fixtures', 'otel-sdk.cjs');
const FAILING_WORKER = join(repoRoot, 'src', 'agent', 'fixtures', 'failing-worker.cjs');

// Six requests, then, once the agent has had time to write their spans, one that ends the process.
const APP = `
const { readFileSync } = require('node:fs');
const { get } = require('node:http');
const { createServer: createTcpServer } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { Worker } = require('node:worker_threads');
const express = require('express');
const { captureError } = require('pharn-node-diagnostics/agent');
const { errorMiddleware, requestMiddleware } = require('pharn-node-diagnostics/express');

const samples = () => {
  try {
    return readFileSync(process.env.PHARN_NODE_DIAGNOSTICS_OUTPUT, 'utf8').split('"eventLoop"').length - 1;
  } catch {
    return 0; // The agent has not created its output file yet.
  }
};
const nextSamples = async (count) => {
  const wanted = samples() + count;
  for (let i = 0; samples() < wanted; i += 1) {
    if (i === 400) throw new Error('the agent wrote too few samples');
    await delay(25);
  }
};

// The service /outgoing calls: a raw TCP server, so that no tracer makes a span of its requests.
const received = [];
const target = createTcpServer((socket) => {
  socket.on('error', () => {});
  socket.once('data', (data) => {
    received.push(String(data).toLowerCase().includes('traceparent'));
    socket.end('HTTP/1.1 200 OK\\r\\ncontent-length: 0\\r\\nconnection: close\\r\\n\\r\\n');
  });
}).listen(0, '127.0.0.1');

const app = express();
app.set('env', 'test');
app.use(requestMiddleware);
app.get('/ok', (req, res) => res.end('ok'));
app.get('/outgoing', async (req, res) => {
  const url = 'http://127.0.0.1:' + target.address().port + '/';
  await new Promise((resolve, reject) => {
    get(url, { agent: false }, (reply) => {
      reply.resume();
      reply.on('end', resolve);
    }).on('error', reject);
  });
  await (await fetch(url)).text();
  console.log('received=' + JSON.stringify(received));
  res.end('ok');
});
app.get('/captured', (req, res) => {
  captureError(new RangeError('captured'));
  res.end('ok');
});
app.get('/thrown', async () => {
  await delay(1);
  throw new TypeError('thrown');
});
app.get('/late', (req, res, next) => {
  req.resume();
  req.on('end', () => next(new SyntaxError('late')));
});
app.get('/worker', (req, res) => {
  const worker = new Worker(${JSON.stringify(FAILING_WORKER)});
  worker.on('error', () => res.end('ok'));
  worker.postMessage('fail');
});
app.get('/crash', () => {
  setImmediate(() => {
    throw new EvalError('crash');
  });
});
app.use(errorMiddleware);

const server = app.listen(0, '127.0.0.1', async () => {
  const { port } = server.address();
  const send = (path) =>
    new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    });
  await nextSamples(1);
  for (const path of ['/ok', '/outgoing', '/captured', '/thrown', '/late', '/worker']) await send(path);
  // A tick writes its sample before its spans, so the spans of the last request are written by the
  // time the second sample is.
  await nextSamples(2);
  await send('/crash');
});
`;

const PATHS = ['/ok', '/outgoing', '/captured', '/thrown', '/late', '/worker', '/crash'];
const ERROR_CLASSES: Record<string, string> = {
  '/captured': 'RangeError',
  '/thrown': 'TypeError',
  '/late': 'SyntaxError',
  '/worker': 'URIError',
  '/crash': 'EvalError',
};

type Line = Record<string, unknown>;

type Run = {
  /** The agent's `error` line for a path, by the class that path throws. */
  errorOf(path: string): Line | undefined;
  /** The agent's span lines of the requests the app received. */
  spans: Line[];
  /** Its span lines of the two requests the app sent, one with each HTTP client. */
  outgoing: Line[];
  /** What the app printed: whether each of those two carried a `traceparent`. */
  stdout: string;
  /** The agent's cumulative loss counters on its last sample line. */
  dropped: unknown;
  /** What OpenTelemetry traced, one entry per span. */
  otel: { path: string; traceId: string }[];
  otelIdOf(path: string): string | undefined;
  /** The agent's own lines on stderr. */
  agentLines: string[];
};

const SPANS_SKIPPED =
  /^\[pharn-node-diagnostics\] warning: an OpenTelemetry tracer provider is registered.*PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1/;

function linesOf(file: string): Line[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Line);
}

/** Runs the app with `preloads` in order, until its last request ends it. */
function run(name: string, preloads: string[], env: Record<string, string> = {}): Run {
  const output = join(dir, `${name}.ndjson`);
  const spansFile = join(dir, `${name}.otel.ndjson`);
  const child = spawnSync(
    process.execPath,
    [...preloads.flatMap((file) => ['--require', file]), '--input-type=commonjs', '-e', APP],
    {
      // The repo root, where `express` and the package's own name both resolve.
      cwd: repoRoot,
      env: cliEnv({
        PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
        PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50',
        PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS: '*',
        TEST_SPANS_FILE: spansFile,
        ...env,
      }),
      encoding: 'utf8',
      timeout: RUN_TIMEOUT_MS,
    },
  );
  expect(child.error, `child failed to run: ${String(child.error)}`).toBeUndefined();
  expect(child.stderr).toContain('EvalError: crash');
  expect(child.status, child.stderr).toBe(1);

  const lines = linesOf(output);
  const errors = lines.filter((line) => line['type'] === 'error');
  expect(errors).toHaveLength(Object.keys(ERROR_CLASSES).length);
  const otel = linesOf(spansFile) as Run['otel'];
  return {
    errorOf: (path) => errors.find((line) => line['class'] === ERROR_CLASSES[path]),
    spans: lines.filter((line) => line['type'] === 'span' && line['kind'] === undefined),
    outgoing: lines.filter((line) => line['kind'] === 'client'),
    stdout: child.stdout,
    dropped: lines.filter((line) => 'eventLoop' in line).at(-1)?.['dropped'],
    otel,
    otelIdOf: (path) => otel.find((span) => span.path === path)?.traceId,
    agentLines: child.stderr
      .split('\n')
      .filter((line) => line.includes('[pharn-node-diagnostics]')),
  };
}

const ORDERS = [
  ['the agent first', [AGENT, OTEL_SDK]],
  ['the SDK first', [OTEL_SDK, AGENT]],
] as const;

const runs = new Map<string, Run>();
/** The run with the agent's defaults and this load order, made once. */
function defaultRun(order: string, preloads: readonly string[]): Run {
  const existing = runs.get(order);
  if (existing !== undefined) return existing;
  const made = run(order.replaceAll(' ', '-'), [...preloads]);
  runs.set(order, made);
  return made;
}

describe('the agent beside an OpenTelemetry SDK (CORE-1133)', () => {
  for (const [order, preloads] of ORDERS) {
    it(`AC1: error lines carry the OTel trace id (${order})`, () => {
      const { errorOf, otelIdOf } = defaultRun(order, preloads);
      for (const path of Object.keys(ERROR_CLASSES)) {
        expect(otelIdOf(path), path).toMatch(/^[0-9a-f]{32}$/);
        expect(errorOf(path)?.['traceId'], path).toBe(otelIdOf(path));
      }
      expect(errorOf('/thrown')).toMatchObject({ origin: 'handled', route: '/thrown' });
      expect(errorOf('/worker')).toMatchObject({ origin: 'uncaught' });
      expect(errorOf('/crash')).toMatchObject({ origin: 'uncaught' });
    }, 60_000);

    it(`AC2: requests are not traced twice, and the agent says so once (${order})`, () => {
      const { spans, outgoing, dropped, otel, agentLines } = defaultRun(order, preloads);
      expect(agentLines).toEqual([expect.stringMatching(SPANS_SKIPPED)]);
      expect(otel.map((span) => span.path)).toEqual(PATHS);
      expect(spans).toEqual([]);
      expect(outgoing).toEqual([]);
      expect(dropped).toEqual({ samples: 0, spans: 0 });
    }, 60_000);

    it(`adds no traceparent to outgoing requests, although every host is allowed (${order})`, () => {
      expect(defaultRun(order, preloads).stdout).toBe('received=[false,false]\n');
    }, 60_000);
  }

  it('PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1 keeps the spans of Pharn Node Diagnostics, and a span shares its error’s id', () => {
    const both = run('both', [AGENT, OTEL_SDK], { PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL: '1' });
    const { errorOf, spans, outgoing, otelIdOf, agentLines, stdout } = both;
    expect(agentLines).toEqual([]);
    const idOf = (path: string): unknown =>
      spans.find((span) => span['path'] === path)?.['traceId'];
    // The request that crashed the process never finished, so it has no span.
    expect(spans.map((span) => span['path'])).toEqual([
      '/ok',
      '/outgoing',
      '/captured',
      '/thrown',
      '/late',
      '/worker',
    ]);
    expect(idOf('/thrown')).toBe(otelIdOf('/thrown'));
    expect(errorOf('/thrown')?.['traceId']).toBe(otelIdOf('/thrown'));
    // A request that sent others shares the OpenTelemetry id with them (CORE-1134).
    const calling = spans.find((span) => span['path'] === '/outgoing');
    expect(calling?.['traceId']).toBe(otelIdOf('/outgoing'));
    expect(outgoing.map((span) => [span['traceId'], span['parentSpanId']])).toEqual([
      [otelIdOf('/outgoing'), calling?.['spanId']],
      [otelIdOf('/outgoing'), calling?.['spanId']],
    ]);
    expect(stdout).toBe('received=[false,false]\n');
    // Nothing asked for the id of this request, so its span still has the one Pharn Node Diagnostics gave it.
    expect(idOf('/ok')).toMatch(/^[0-9a-f]{32}$/);
    expect(idOf('/ok')).not.toBe(otelIdOf('/ok'));
  }, 60_000);
});
