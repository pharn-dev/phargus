import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import type { Readable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cliEnv,
  diagnostics,
  EVENT_TIMEOUT_MS,
  HTTP_TIMEOUT_MS,
  openEvents,
  parseSse,
  repoRoot,
  sleep,
  STARTUP_TIMEOUT_MS,
  stopCli as stopExample,
  track,
  waitFor,
  waitForWindow,
  type Proc,
} from '../../test/support.js';

// AC-1 (CORE-521): the express-app example's error middleware hands the error to `captureError`,
// answers 500, and the collector behind the dashboard holds one handled error carrying the trace id
// of that request's span.

const EXAMPLE_ENTRY = 'examples/express-app/index.mjs';
const APP_LINE = /^\[express-app\] app listening on http:\/\/127\.0\.0\.1:(\d+)$/m;
const DASHBOARD_LINE = /^\[express-app\] dashboard listening on http:\/\/127\.0\.0\.1:(\d+)$/m;

type ExampleRun = Proc<ChildProcessByStdio<null, Readable, Readable>>;

async function waitForPorts(run: ExampleRun): Promise<{ appPort: number; dashboardPort: number }> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  for (;;) {
    const app = APP_LINE.exec(run.stdout());
    const dashboard = DASHBOARD_LINE.exec(run.stdout());
    if (app && dashboard) {
      return { appPort: Number(app[1]), dashboardPort: Number(dashboard[1]) };
    }
    if (run.exitInfo() !== undefined || Date.now() > deadline) {
      throw new Error(`the example did not report its addresses\n${diagnostics(run)}`);
    }
    await sleep(25);
  }
}

function httpGet(port: number, path: string): Promise<number> {
  return new Promise((done, fail) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', agent: false },
      (response) => {
        response.on('error', fail);
        response.on('end', () => {
          done(response.statusCode ?? 0);
        });
        response.resume();
      },
    );
    request.on('error', fail);
    request.setTimeout(HTTP_TIMEOUT_MS, () => {
      request.destroy(new Error(`GET ${path} timed out`));
    });
    request.end();
  });
}

type Item = { origin?: unknown; class?: unknown; traceId?: unknown };

function eventsOf(body: string, name: string): Record<string, unknown>[] {
  return parseSse(body)
    .filter((event) => event.event === name)
    .map((event) => JSON.parse(event.data.join('\n')) as Record<string, unknown>);
}

function handledErrors(body: string): Item[] {
  return eventsOf(body, 'window').flatMap((w) => {
    const errors = w['errors'] as { items?: Item[] } | undefined;
    return (errors?.items ?? []).filter((item) => item.origin === 'handled');
  });
}

let current: ExampleRun | undefined;
let closeSse: (() => void) | undefined;

afterAll(async () => {
  closeSse?.();
  if (current !== undefined) {
    await stopExample(current);
  }
}, 40_000);

describe('examples/express-app: a handled error reaches the collector', () => {
  it('AC-1: GET /error answers 500 and the collector shows one handled error tied to that request span (same traceId)', async () => {
    const run = track(
      spawn(process.execPath, [EXAMPLE_ENTRY], {
        cwd: repoRoot,
        env: cliEnv({ APP_PORT: '0', DASHBOARD_PORT: '0' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    current = run;
    const { appPort, dashboardPort } = await waitForPorts(run);
    const sse = await openEvents(dashboardPort);
    closeSse = () => sse.request.destroy();
    // A window means the agent is running and writing.
    await waitForWindow(sse, run);

    expect(await httpGet(appPort, '/error')).toBe(500);

    await waitFor(
      () =>
        handledErrors(sse.body()).length > 0 &&
        eventsOf(sse.body(), 'span').some((s) => s['name'] === 'GET /error'),
      EVENT_TIMEOUT_MS,
      () =>
        `a handled error and the GET /error span\nSSE body:\n${sse.body()}\n${diagnostics(run)}`,
    );
    // Read on for a few windows so a duplicate would show up.
    await sleep(2_500);

    const spans = eventsOf(sse.body(), 'span').filter((s) => s['name'] === 'GET /error');
    expect(spans).toHaveLength(1);
    expect(spans[0]?.['statusCode']).toBe(500);
    const errors = handledErrors(sse.body());
    expect(errors).toHaveLength(1);
    expect(errors[0]?.class).toBe('Error');
    expect(errors[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(errors[0]?.traceId).toBe(spans[0]?.['traceId']);
    expect(sse.errors).toEqual([]);
  }, 90_000);
});
