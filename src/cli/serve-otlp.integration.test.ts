import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, makeSample, tempDir, waitFor } from '../../test/support.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import {
  schemaErrors,
  startIntake,
  type Intake,
  type IntakeRequest,
} from '../pharn/fixtures/intake.js';
import { main, type MainIo } from './main.js';
import { SHUTDOWN_TIMEOUT_MS } from './serve.js';

// CORE-1128: `pharn-node-diagnostics serve` sends windows and spans over OTLP only with an endpoint or with the
// observatory opt-in and the pharn.dev key. Every intake here listens on 127.0.0.1, and `fetch` to
// any other host fails the test.

/** Test values, not credentials: built so no secret scanner reads them as one. */
const KEY = ['test', 'key', 'otlp'].join('-');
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
  // The exporters read these from the process, not from the `env` given to `main`.
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', undefined);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY', undefined);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  // The mark a key leaves on the process (`src/shared/pharn-key.ts`).
  Reflect.deleteProperty(globalThis, Symbol.for('pharn-node-diagnostics.pharnKey'));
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
/** Everything a request carries, as one text. */
const wholeRequests = (requests: readonly IntakeRequest[]): string => JSON.stringify(requests);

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
  it.each(['--otlp-observatory', 'PHARN_NODE_DIAGNOSTICS_OBSERVATORY'])(
    'AC-1: with the key and %s, sends metrics and traces to the intake',
    async (source) => {
      const [errors, observatory] = [await intake(), await intake()];
      const env = {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
        PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL: baseOf(observatory),
      };
      const lines =
        source === '--otlp-observatory'
          ? await served(env, [source])
          : await served({ ...env, [source]: '1' });

      expectBothSignals(observatory);
      for (const { headers } of observatory.requests) {
        expect(headers['authorization']).toBe(`Bearer ${KEY}`);
      }
      expect(errors.requests).toHaveLength(1);
      expect(lines).toContain(
        `sending OTLP metrics and traces to ${originOf(observatory)} (${source}): metadata only, no request paths, host name or pid`,
      );
      expect(lines.at(-1)).toMatch(/ pharn\.dropped=0 otlp\.sent=3 otlp\.dropped=0$/);
      expect(lines.join('\n')).not.toContain(KEY);
    },
    30_000,
  );

  it('AC-2: with only the key, nothing goes over OTLP and errors go out as today', async () => {
    const [errors, observatory] = [await intake(), await intake()];
    const lines = await served({
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
      PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL: baseOf(observatory),
    });
    expect(observatory.requests).toHaveLength(0);
    expect(fetched).toEqual([errors.url]);
    expect(errors.requests).toHaveLength(1);
    expect(schemaErrors(JSON.parse(errors.requests[0]?.body ?? ''))).toEqual([]);
    expect(lines.join('\n')).not.toMatch(/OTLP|otlp\./);
  }, 30_000);

  it.each(['--otlp-endpoint', 'OTEL_EXPORTER_OTLP_ENDPOINT'])(
    'AC-3: an endpoint from %s works beside the key and never receives it',
    async (source) => {
      const [errors, backend] = [await intake(), await intake()];
      const env = {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
        OTEL_EXPORTER_OTLP_HEADERS: HEADERS,
      };
      const lines =
        source === '--otlp-endpoint'
          ? await served(env, [source, baseOf(backend)])
          : await served({ ...env, [source]: baseOf(backend) });

      expectBothSignals(backend);
      for (const { headers } of backend.requests) {
        expect(headers['x-backend-auth']).toBe(HEADER_VALUE);
        expect(headers['authorization']).toBeUndefined();
      }
      expect(wholeRequests(backend.requests)).not.toContain(KEY);
      expect(lines).toContain(
        `sending OTLP metrics and traces to ${originOf(backend)} (${source}): metadata only, because a pharn.dev key is set`,
      );
      expect(lines.at(-1)).toMatch(/ otlp\.sent=3 otlp\.dropped=0$/);
      expect(lines.join('\n')).not.toContain(HEADER_VALUE);
      expect(lines.join('\n')).not.toContain(encodeURIComponent(HEADER_VALUE));
    },
    30_000,
  );

  it('AC-3, AC-4 control: without a key, an endpoint gets the request path and the host name', async () => {
    const backend = await intake();
    const lines = await served({}, ['--otlp-endpoint', baseOf(backend)]);
    expectBothSignals(backend);
    expect(bodies(backend)).toContain('/users/42');
    expect(bodies(backend)).toContain('host.name');
    expect(lines).toContain(
      `sending OTLP metrics and traces to ${originOf(backend)} (--otlp-endpoint), with request paths, the host name and the pid`,
    );
  }, 30_000);

  it('AC-4: raw paths, the host name and the pid never reach the observatory', async () => {
    const [errors, observatory] = [await intake(), await intake()];
    await served(
      {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
        PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL: baseOf(observatory),
      },
      ['--otlp-observatory'],
    );
    expectBothSignals(observatory);
    for (const text of ['/users/42', 'url.path', 'host.name', 'process.pid', hostname()]) {
      expect(bodies(observatory)).not.toContain(text);
    }
    expect(spansAt(observatory).map(({ name }) => name)).toEqual(['GET', 'GET /users/:id']);
  }, 30_000);

  it('with OTEL_EXPORTER_OTLP_ENDPOINT also set, the observatory wins and gets the key only', async () => {
    const [errors, observatory, backend] = [await intake(), await intake(), await intake()];
    const lines = await served(
      {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
        PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL: baseOf(observatory),
        OTEL_EXPORTER_OTLP_ENDPOINT: baseOf(backend),
        OTEL_EXPORTER_OTLP_HEADERS: `${HEADERS},${AUTH_HEADERS}`,
      },
      ['--otlp-observatory'],
    );
    expect(backend.requests).toHaveLength(0);
    expectBothSignals(observatory);
    for (const { headers } of observatory.requests) {
      expect(headers['authorization']).toBe(`Bearer ${KEY}`);
    }
    expect(wholeRequests(observatory.requests)).not.toMatch(
      /x-backend-auth|header value|backend-value/,
    );
    expect(lines.join('\n')).not.toContain('backend-value');
    expect(lines.filter((line) => /^warning:.*OTLP/.test(line))).toEqual([
      'warning: --otlp-observatory is on and OTLP goes to one destination: OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS are ignored',
    ]);
  }, 30_000);

  it.each(['--otlp-observatory', 'PHARN_NODE_DIAGNOSTICS_OBSERVATORY'])(
    'refuses --otlp-endpoint next to %s with exit 2 and sends nothing',
    async (source) => {
      const [errors, observatory, backend] = [await intake(), await intake(), await intake()];
      const isFlag = source === '--otlp-observatory';
      const run = serve(
        ['--otlp-endpoint', baseOf(backend), ...(isFlag ? [source] : []), writeCapture()],
        {
          PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
          PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
          PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL: baseOf(observatory),
          ...(isFlag ? {} : { [source]: '1' }),
        },
      );
      await waitFor(() => run.lines.length > 0, TIMEOUT_MS, 'the first line');
      expect(run.lines[0]).toMatch(/^--otlp-endpoint and \S+ cannot be used together: /);
      expect(run.lines[0]).not.toContain(originOf(backend));
      expect(await run.exited).toBe(2);
      expect(fetched).toEqual([]);
    },
    30_000,
  );

  it('sends a typed endpoint the authorization of OTEL_EXPORTER_OTLP_HEADERS and never the key', async () => {
    const [errors, backend] = [await intake(), await intake()];
    const lines = await served(
      {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
        OTEL_EXPORTER_OTLP_HEADERS: AUTH_HEADERS,
      },
      ['--otlp-endpoint', baseOf(backend)],
    );
    expectBothSignals(backend);
    for (const { headers } of backend.requests) {
      expect(headers['authorization']).toBe(BACKEND_AUTH);
    }
    expect(wholeRequests(backend.requests)).not.toContain(KEY);
    expect(errors.requests[0]?.headers['authorization']).toBe(`Bearer ${KEY}`);
    expect(lines.join('\n')).not.toContain('backend-value');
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
    const lines = await served({}, ['--otlp-endpoint', baseOf(backend)]);
    expect(lines.join('\n')).not.toContain('forcing exit');
    expect(lines.at(-1)).toMatch(/ otlp\.sent=0 otlp\.dropped=3$/);
  }, 30_000);

  it('with both links hung, closes them together: exits in time and counts both losses', async () => {
    const [errors, observatory] = [await intake(), await intake()];
    for (const hung of [errors, observatory]) hung.respond(() => undefined);
    const run = await replayed(
      {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
        PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL: baseOf(observatory),
      },
      ['--otlp-observatory'],
    );
    const stoppedAt = performance.now();
    expect(await run.stop()).toBe(0);
    // Each link may take 2 s: one after the other would need 4 s or more, and the bound is 3.5 s.
    expect(performance.now() - stoppedAt).toBeLessThan(SHUTDOWN_TIMEOUT_MS - 1500);
    expect(run.lines.join('\n')).not.toContain('forcing exit');
    expect(errors.requests).toHaveLength(1);
    expect(run.lines.at(-1)).toMatch(/ pharn\.dropped=1 otlp\.sent=0 otlp\.dropped=3$/);
  }, 30_000);

  it('does not follow a redirect from the observatory: its target gets nothing, the loss is counted', async () => {
    const [errors, observatory, target] = [await intake(), await intake(), await intake()];
    observatory.respond((res) => {
      res.writeHead(307, { location: `${originOf(target)}/redirect-target` }).end();
    });
    const lines = await served(
      {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
        PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL: baseOf(observatory),
      },
      ['--otlp-observatory'],
    );
    expect(target.requests).toHaveLength(0);
    // One request per signal: a redirect is not retried.
    expectBothSignals(observatory);
    const failure = `OTLP export to ${originOf(observatory)} failed: redirect (status 307) not followed`;
    expect(lines.filter((line) => line.startsWith('OTLP export'))).toEqual([failure, failure]);
    expect(lines.at(-1)).toMatch(/ pharn\.dropped=0 otlp\.sent=0 otlp\.dropped=3$/);
    expect(lines.join('\n')).not.toContain(KEY);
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
