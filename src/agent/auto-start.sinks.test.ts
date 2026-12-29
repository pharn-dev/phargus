import { hasSubscribers } from 'node:diagnostics_channel';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rotatedOutputPath, startAgentOnce } from './auto-start.js';
import { captureError, captureRequestError, setCaptureErrorSink } from './capture-error.js';
import { currentTraceId, runWithTrace } from './context.js';
import { disable, drainSpans } from './http-tracing.js';
import { recordRoute, setRecordRouteSink } from './record-route.js';
import { stopRequestCounter } from './request-counter.js';

// What the running agent installs for `captureError` and the framework integrations.

const AGENT_KEY = Symbol.for('pharn-node-diagnostics.agent');
const SINK_KEYS = [
  Symbol.for('pharn-node-diagnostics.captureError'),
  Symbol.for('pharn-node-diagnostics.recordRoute'),
];

type AgentGlobal = { [AGENT_KEY]?: true };

const dir = mkdtempSync(join(tmpdir(), 'pharn-node-diagnostics-auto-start-sinks-'));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setCaptureErrorSink(undefined);
  setRecordRouteSink(undefined);
  disable();
  stopRequestCounter();
  drainSpans();
  delete (globalThis as AgentGlobal)[AGENT_KEY];
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Polls `condition` every 5 ms for up to 5 s. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000 && !condition(); i += 1) {
    await delay(5);
  }
  expect(condition(), what).toBe(true);
}

function installed(): boolean[] {
  return SINK_KEYS.map((key) => Object.hasOwn(globalThis, key));
}

/** Starts the agent writing to `output`; resolves once both sinks are installed. */
async function startWith(output: string, env: Record<string, string> = {}): Promise<void> {
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_OUTPUT', output);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_INTERVAL_MS', '3600000');
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value);
  }
  startAgentOnce();
  await until(() => installed().every(Boolean), 'the agent installed both sinks');
}

describe('startAgentOnce: captureError and recordRoute sinks (CORE-1135)', () => {
  it("writes a request's error with that request's trace id and route, from another trace too", async () => {
    const output = join(dir, 'request.ndjson');
    await startWith(output);
    let traceId: string | undefined;
    const server = createServer((req: IncomingMessage, res) => {
      traceId = currentTraceId();
      recordRoute(req, () => '/users/:id');
      runWithTrace(() => {
        captureRequestError(new TypeError('failed'), req);
      });
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/users/42', agent: false }, (res) => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const lines = (): string[] =>
      (existsSync(output) ? readFileSync(output, 'utf8') : '')
        .split('\n')
        .filter((line) => line.includes('"type":"error"'));
    await until(() => lines().length > 0, 'the agent wrote the error');
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(lines().map((line) => JSON.parse(line) as unknown)).toMatchObject([
      { origin: 'handled', class: 'TypeError', traceId, route: '/users/:id' },
    ]);
  });

  it('removes both sinks and the request counter when the agent disables itself', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const output = join(dir, 'broken.ndjson');
    // The second line needs a rotation, and a directory with a file in it cannot be replaced.
    mkdirSync(rotatedOutputPath(output));
    writeFileSync(join(rotatedOutputPath(output), 'file'), '');
    await startWith(output, { PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES: '1' });
    expect(hasSubscribers('http.server.request.start')).toBe(true);
    captureError(new Error('first'));
    captureError(new Error('second'));
    await until(() => stderr.mock.calls.length > 0, 'the agent reported the failure');
    expect(String(stderr.mock.calls[0]?.[0])).toContain(
      '[pharn-node-diagnostics] agent disabled: cannot rotate',
    );
    expect(installed()).toEqual([false, false]);
    expect(hasSubscribers('http.server.request.start')).toBe(false);
  });
});
