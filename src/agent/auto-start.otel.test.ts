import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { startAgentOnce } from './auto-start.js';
import { disable, drainSpans } from './http-tracing.js';
import { stopRequestCounter } from './request-counter.js';

const AGENT_KEY = Symbol.for('pharn-node-diagnostics.agent');
const API_KEY = Symbol.for('opentelemetry.js.api.1');

const globals = globalThis as { [AGENT_KEY]?: true; [API_KEY]?: unknown };
const original = Object.getOwnPropertyDescriptor(globalThis, API_KEY);

const dir = mkdtempSync(join(tmpdir(), 'pharn-node-diagnostics-auto-start-otel-'));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  disable();
  stopRequestCounter();
  drainSpans();
  delete globals[AGENT_KEY];
  delete globals[API_KEY];
  if (original !== undefined) {
    Object.defineProperty(globalThis, API_KEY, original);
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Line = Record<string, unknown>;

function linesOf(output: string): Line[] {
  const text = existsSync(output) ? readFileSync(output, 'utf8') : '';
  // The last element is empty, or a line still being written.
  return text
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line) as Line);
}

const isSample = (line: Line): boolean => 'eventLoop' in line;
const spanPaths = (output: string): unknown[] =>
  linesOf(output)
    .filter((line) => line['type'] === 'span')
    .map((line) => line['path']);

/** Waits for `count` more samples. A tick writes its sample before its spans, so 2 cover a drain. */
async function nextSamples(output: string, count: number): Promise<void> {
  const samples = (): number => linesOf(output).filter(isSample).length;
  const wanted = samples() + count;
  for (let i = 0; i < 1000 && samples() < wanted; i += 1) {
    await delay(5);
  }
  expect(samples()).toBeGreaterThanOrEqual(wanted);
}

/** Serves one request per path, one after another. */
async function serve(paths: readonly string[]): Promise<void> {
  const server = createServer((_req, res) => {
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  for (const path of paths) {
    await new Promise<void>((resolve, reject) => {
      get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    });
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

const WARNING =
  '[pharn-node-diagnostics] warning: an OpenTelemetry tracer provider is registered, so Pharn Node Diagnostics writes no request ' +
  'spans; set PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1 to write them\n';

// One test, because it starts one agent. That agent keeps ticking until this file's process ends and
// drains the one span buffer, so it would take the spans of a second agent started here.
describe('startAgentOnce beside an OpenTelemetry tracer provider (CORE-1133)', () => {
  it('writes no spans while one is registered, says so once, counts none as dropped, and resumes without it', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const agentLines = (): string[] =>
      stderr.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.startsWith('[pharn-node-diagnostics]'));
    const output = join(dir, 'late.ndjson');
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_OUTPUT', output);
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_INTERVAL_MS', '20');
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER', '1');
    startAgentOnce();
    await nextSamples(output, 1);
    await serve(['/before']);
    await nextSamples(output, 2);
    expect(spanPaths(output)).toEqual(['/before']);

    globals[API_KEY] = { trace: {} };
    // Ticks with nothing to skip, as in a process that serves no HTTP, say nothing.
    await nextSamples(output, 2);
    expect(agentLines()).toEqual([]);

    // More than the buffer of 1 holds, so the tracer itself drops some.
    await serve(['/during', '/during', '/during', '/during', '/during']);
    await nextSamples(output, 2);
    expect(agentLines()).toEqual([WARNING]);
    // A later tick that skips spans too does not repeat it.
    await serve(['/during']);
    await nextSamples(output, 2);
    expect(agentLines()).toEqual([WARNING]);
    expect(spanPaths(output)).toEqual(['/before']);
    expect(linesOf(output).filter(isSample).at(-1)?.['dropped']).toEqual({ samples: 0, spans: 0 });

    delete globals[API_KEY];
    await serve(['/after']);
    await nextSamples(output, 2);
    expect(spanPaths(output)).toEqual(['/before', '/after']);
  });
});
