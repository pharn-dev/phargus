import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, makeSample, tempDir, waitFor } from '../../test/support.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import { startIntake, type Intake } from '../../test/intake.js';
import { main, type MainIo } from './main.js';
import { SHUTDOWN_TIMEOUT_MS } from './serve.js';

// CORE-1128: `pharn-node-diagnostics serve` sends windows and spans over OTLP only with an endpoint. Every
// intake here listens on 127.0.0.1, and `fetch` to any other host fails the test.

/** Test values, not credentials: built so no secret scanner reads them as one. */
const HEADER_VALUE = ['test', 'header', 'value=='].join(' ');
const HEADERS = `x-backend-auth=${encodeURIComponent(HEADER_VALUE)}`;
const BACKEND_AUTH = ['Bearer', 'test-backend-value'].join(' ');
const AUTH_HEADERS = `authorization=${encodeURIComponent(BACKEND_AUTH)}`;

const INPUT_ENDED = 'input ended; still serving the collected data (Ctrl-C to stop)';
const TIMEOUT_MS = 20_000;
const TRACE_ID = 'a'.repeat(32);
const SPAN_IDS = ['1'.repeat(16), '2'.repeat(16)];
const METRICS_PATH = '/api/v1/otlp/v1/metrics';
const TRACES_PATH = '/api/v1/otlp/v1/traces';

const intakes: Intake[] = [];
let fetched: string[] = [];

beforeEach(() => {
  fetched = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    fetched.push(input);
    if (new URL(input).hostname !== '127.0.0.1') throw new Error(`fetch to a real host: ${input}`);
    return realFetch(input, init);
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(intakes.splice(0).map((intake) => intake.close()));
});
afterAll(cleanup, 60_000);

async function intake(): Promise<Intake> {
  const started = await startIntake();
  intakes.push(started);
  return started;
}

const originOf = (target: Intake): string => new URL(target.url).origin;
/** The OTLP base address of an intake. */
const baseOf = (target: Intake): string => `${originOf(target)}/api/v1/otlp`;

/** One error, one sample (one window) and two spans: three OTLP items. */
function writeCapture(): string {
  const now = Date.now();
  const span = {
    type: 'span',
    pid: 7,
    traceId: TRACE_ID,
    name: 'GET /users/42',
    method: 'GET',
    path: '/users/42',
    startTimeMs: now - 1000,
    durationNs: 5_000_000,
    statusCode: 200,
  };
  const path = join(tempDir('pharn-node-diagnostics-serve-otlp-'), 'capture.ndjson');
  writeFileSync(
    path,
    [
      { ...makeSample(now - 1000), pid: 7 },
      { ...span, spanId: SPAN_IDS[0] },
      { ...span, spanId: SPAN_IDS[1], route: '/users/:id' },
      {
        type: 'error',
        pid: 7,
        timestamp: now - 1000,
        origin: 'uncaught',
        class: 'RangeError',
        frames: [{ file: '/srv/app/dist/app.js', line: 2, column: 1, function: 'boot' }],
      },
    ]
      .map((record) => encodeNdjsonLine(record))
      .join(''),
  );
  return path;
}

type Served = { lines: string[]; exited: Promise<number>; stop: () => Promise<number> };

function serve(argv: readonly string[], env: NodeJS.ProcessEnv): Served {
  const signals = new EventEmitter();
  const lines: string[] = [];
  const io: MainIo = {
    env,
    stdin: () => new PassThrough(),
    output: () => new PassThrough(),
    signals,
    write: (text) => lines.push(text),
    forceExit: (code) => {
      throw new Error(`forced exit ${String(code)}: ${lines.join('\n')}`);
    },
    stdout: () => undefined,
  };
  const exited = main(['serve', '--port', '0', ...argv], io);
  return {
    lines,
    exited,
    stop: () => {
      signals.emit('SIGTERM');
      return exited;
    },
  };
}

/** Starts serve on the capture and resolves once it is read. */
async function replayed(env: NodeJS.ProcessEnv, flags: readonly string[] = []): Promise<Served> {
  const run = serve([...flags, writeCapture()], env);
  await waitFor(
    () => run.lines.includes(INPUT_ENDED),
    TIMEOUT_MS,
    () => run.lines.join('\n'),
  );
  return run;
}

/** Replays the capture, stops with SIGTERM once it is read, and returns what serve printed. */
async function served(env: NodeJS.ProcessEnv, flags: readonly string[] = []): Promise<string[]> {
  const run = await replayed(env, flags);
  expect(await run.stop()).toBe(0);
  return run.lines;
}

const bodies = (target: Intake): string => target.requests.map(({ body }) => body).join('\n');
const paths = (target: Intake): string[] => target.requests.map(({ url }) => url).sort();

type Traces = {
  resourceSpans: { scopeSpans: { spans: { name: string; spanId: string }[] }[] }[];
};
function spansAt(target: Intake): { name: string; spanId: string }[] {
  return target.requests
    .filter(({ url }) => url === TRACES_PATH)
    .flatMap(({ body }) => (JSON.parse(body) as Traces).resourceSpans)
    .flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans));
}

function expectBothSignals(target: Intake): void {
  expect(paths(target)).toEqual([METRICS_PATH, TRACES_PATH]);
  expect(target.requests.find(({ url }) => url === METRICS_PATH)?.body).toMatch(
    /"name":"pharn_node_diagnostics\./,
  );
  expect(spansAt(target).map(({ spanId }) => spanId)).toEqual(SPAN_IDS);
}

describe('pharn-node-diagnostics serve and OTLP', () => {
  it('without an endpoint, sends nothing and says nothing of OTLP', async () => {
    const lines = await served({ OTEL_EXPORTER_OTLP_HEADERS: HEADERS });
    expect(fetched).toEqual([]);
    expect(lines.join('\n')).not.toMatch(/OTLP|otlp\./);
  }, 30_000);

  it.each(['--otlp-endpoint', 'OTEL_EXPORTER_OTLP_ENDPOINT'])(
    'an endpoint from %s gets metrics, traces and the headers, and no header value is printed',
    async (source) => {
      const backend = await intake();
      const env = { OTEL_EXPORTER_OTLP_HEADERS: `${HEADERS},${AUTH_HEADERS}` };
      const lines =
        source === '--otlp-endpoint'
          ? await served(env, [source, baseOf(backend)])
          : await served({ ...env, [source]: baseOf(backend) });

      expectBothSignals(backend);
      for (const { headers } of backend.requests) {
        expect(headers['x-backend-auth']).toBe(HEADER_VALUE);
        expect(headers['authorization']).toBe(BACKEND_AUTH);
      }
      expect(lines).toContain(
        `sending OTLP metrics and traces to ${originOf(backend)} (${source}), with request paths, the host name and the pid`,
      );
      expect(lines.at(-1)).toMatch(/ otlp\.sent=3 otlp\.dropped=0$/);
      expect(lines.join('\n')).not.toContain(HEADER_VALUE);
      expect(lines.join('\n')).not.toContain(encodeURIComponent(HEADER_VALUE));
      expect(lines.join('\n')).not.toContain('backend-value');
    },
    30_000,
  );

  it('sends the endpoint the request path and the host name', async () => {
    const backend = await intake();
    await served({}, ['--otlp-endpoint', baseOf(backend)]);
    expectBothSignals(backend);
    expect(bodies(backend)).toContain('/users/42');
    expect(bodies(backend)).toContain('host.name');
    expect(spansAt(backend).map(({ name }) => name)).toEqual(['GET /users/42', 'GET /users/42']);
  }, 30_000);

  it('with the endpoint down, counts the loss, reports it once per signal and exits 0', async () => {
    const backend = await startIntake();
    await backend.close();
    const lines = await served({}, ['--otlp-endpoint', baseOf(backend)]);
    expect(lines.at(-1)).toMatch(/ otlp\.sent=0 otlp\.dropped=3$/);
    const failures = lines.filter((line) => line.startsWith('OTLP export'));
    expect(failures).toHaveLength(2);
    for (const line of failures) {
      expect(line).toContain(originOf(backend));
      expect(line).not.toContain('/api/v1/otlp');
    }
  }, 30_000);

  it('with an endpoint that never answers, still shuts down in time and counts the loss', async () => {
    const backend = await intake();
    backend.respond(() => undefined);
    const run = await replayed({}, ['--otlp-endpoint', baseOf(backend)]);
    const stoppedAt = performance.now();
    expect(await run.stop()).toBe(0);
    // The two exporters may take 2 s each and close together: the bound is 3.5 s.
    expect(performance.now() - stoppedAt).toBeLessThan(SHUTDOWN_TIMEOUT_MS - 1500);
    expect(run.lines.join('\n')).not.toContain('forcing exit');
    expect(paths(backend)).toEqual([METRICS_PATH, TRACES_PATH]);
    expect(run.lines.at(-1)).toMatch(/ otlp\.sent=0 otlp\.dropped=3$/);
  }, 30_000);

  it('does not follow a redirect: its target gets nothing, the loss is counted', async () => {
    const [backend, target] = [await intake(), await intake()];
    backend.respond((res) => {
      res.writeHead(307, { location: `${originOf(target)}/redirect-target` }).end();
    });
    const lines = await served({ OTEL_EXPORTER_OTLP_HEADERS: AUTH_HEADERS }, [
      '--otlp-endpoint',
      baseOf(backend),
    ]);
    expect(target.requests).toHaveLength(0);
    // One request per signal: a redirect is not retried.
    expectBothSignals(backend);
    const failure = `OTLP export to ${originOf(backend)} failed: redirect (status 307) not followed`;
    expect(lines.filter((line) => line.startsWith('OTLP export'))).toEqual([failure, failure]);
    expect(lines.at(-1)).toMatch(/ otlp\.sent=0 otlp\.dropped=3$/);
    expect(lines.join('\n')).not.toContain('backend-value');
    expect(lines.join('\n')).not.toContain('redirect-target');
  }, 30_000);

  it.each([
    ['a value with a line feed', 'x-pasted-name=pasted-value%0A', /pasted/],
    ['a reserved name', 'content-type=pasted-value', /pasted/],
    ['a name that is not a header name', 'pasted name=pasted-value', /pasted/],
  ])(
    'refuses %s in OTEL_EXPORTER_OTLP_HEADERS with exit 2, quoting nothing',
    async (_what, headers, secret) => {
      const backend = await intake();
      const run = serve([writeCapture()], {
        OTEL_EXPORTER_OTLP_ENDPOINT: baseOf(backend),
        OTEL_EXPORTER_OTLP_HEADERS: headers,
      });
      expect(await run.exited).toBe(2);
      expect(run.lines).toHaveLength(1);
      expect(run.lines[0]).toMatch(/^cannot use OTEL_EXPORTER_OTLP_HEADERS: /);
      expect(run.lines[0]).not.toMatch(secret);
      expect(backend.requests).toHaveLength(0);
    },
    30_000,
  );

  it('with an input file that is missing, exits 1 and sends nothing', async () => {
    const backend = await intake();
    const missing = join(tempDir('pharn-node-diagnostics-serve-otlp-'), 'missing.ndjson');
    const run = serve(['--otlp-endpoint', baseOf(backend), missing], {});
    expect(await run.exited).toBe(1);
    expect(backend.requests).toHaveLength(0);
  }, 30_000);
});
