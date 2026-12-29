import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimAgent, startAgent, startAgentOnce, type InProcessOutput } from './auto-start.js';
import { captureError, setCaptureErrorSink } from './capture-error.js';
import type { ErrorRecord } from './error-record.js';
import { disable, drainSpans } from './http-tracing.js';
import { setRecordRouteSink } from './record-route.js';
import { stopRequestCounter } from './request-counter.js';

// CORE-1126: `startAgent` with an output inside the process, as `pharn-node-diagnostics/observatory`
// starts it. Nothing goes to stdout or to the configured output.

const AGENT_KEY = Symbol.for('pharn-node-diagnostics.agent');
const SINK_KEY = Symbol.for('pharn-node-diagnostics.captureError');
const WAIT = { timeout: 20_000, interval: 5 };

const dir = mkdtempSync(join(tmpdir(), 'pharn-node-diagnostics-in-process-'));
let stops: (() => Promise<void>)[] = [];

/** An output in memory: the lines written to it and the uncaught errors handed over. */
type Memory = InProcessOutput & { lines: () => Record<string, unknown>[]; errors: ErrorRecord[] };

function memory(): Memory {
  let text = '';
  const errors: ErrorRecord[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      text += chunk.toString('utf8');
      callback();
    },
  });
  destination.on('error', () => undefined);
  return {
    destination,
    errors,
    onUncaughtError: (record) => {
      errors.push(record);
    },
    lines: () =>
      text
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function start(output: InProcessOutput): (() => Promise<void>) | undefined {
  const stop = startAgent(() => output);
  if (stop !== undefined) stops.push(stop);
  return stop;
}

function captureInstalled(): boolean {
  return Object.hasOwn(globalThis, SINK_KEY);
}

function emitUncaught(error: Error): void {
  process.emit('uncaughtExceptionMonitor', error, 'uncaughtException');
}

function writeConfig(name: string, config: unknown): string {
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(config));
  return file;
}

beforeEach(() => {
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_INTERVAL_MS', '20');
});

afterEach(async () => {
  await Promise.allSettled(stops.map((stop) => stop()));
  stops = [];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setCaptureErrorSink(undefined);
  setRecordRouteSink(undefined);
  disable();
  stopRequestCounter();
  drainSpans();
  delete (globalThis as Record<symbol, unknown>)[AGENT_KEY];
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('startAgent with an in-process output (CORE-1126)', () => {
  it('writes samples and handled errors there, no span line, and nothing to stdout or PHARN_NODE_DIAGNOSTICS_OUTPUT', async () => {
    const stdout = vi.spyOn(process.stdout, 'write');
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_OUTPUT', join(dir, 'ignored.ndjson'));
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES', '1');
    const output = memory();
    start(output);
    await vi.waitFor(() => expect(captureInstalled()).toBe(true), WAIT);

    const server = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/users/42', agent: false }, (res) => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    captureError(new TypeError('a secret message'));

    // Either can come first: a sample may count the request before captureError is called.
    await vi.waitFor(() => {
      expect(output.lines().some((line) => Number(line['requests']) >= 1)).toBe(true);
      expect(output.lines().some((line) => line['type'] === 'error')).toBe(true);
    }, WAIT);
    emitUncaught(new RangeError('another secret'));

    const types = output.lines().map((line) => line['type']);
    expect(types.filter((type) => type === 'span')).toEqual([]);
    expect(types.filter((type) => type === 'header')).toHaveLength(1);
    const handled = output.lines().filter((line) => line['type'] === 'error');
    expect(handled).toMatchObject([{ origin: 'handled', class: 'TypeError' }]);
    expect(handled[0]).not.toHaveProperty('message');
    // The skipped spans are not a loss.
    const samples = output.lines().filter((line) => line['type'] === undefined);
    expect(samples.at(-1)?.['dropped']).toMatchObject({ samples: 0, spans: 0 });
    expect(output.errors).toMatchObject([{ origin: 'uncaught', class: 'RangeError' }]);
    expect(output.errors[0]).not.toHaveProperty('message');
    expect(stdout).not.toHaveBeenCalled();
    expect(readdirSync(dir)).not.toContain('ignored.ndjson');
  });

  it('takes an uncaught error thrown before the config is loaded', async () => {
    const output = memory();
    start(output);
    emitUncaught(new Error('at startup'));
    expect(output.errors).toMatchObject([{ origin: 'uncaught', class: 'Error' }]);
  });

  it('does not record an error before a config file is read: the file may turn the agent off', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_CONFIG', writeConfig('on', { enabled: true }));
    const output = memory();
    start(output);
    emitUncaught(new Error('too early'));
    expect(output.errors).toEqual([]);
    await vi.waitFor(() => expect(captureInstalled()).toBe(true), WAIT);
    emitUncaught(new Error('after the file'));
    expect(output.errors).toHaveLength(1);
  });

  it('ends the output when the config file turns the agent off', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_CONFIG', writeConfig('off', { enabled: false }));
    const output = memory();
    const stop = start(output);
    await vi.waitFor(() => expect(output.destination.writableFinished).toBe(true), WAIT);
    expect(output.lines()).toEqual([]);
    expect(captureInstalled()).toBe(false);
    await expect(stop?.()).resolves.toBeUndefined();
  });

  it('stop() called while the config loads waits for the start, then ends the output', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_COMMIT', 'abcdef1');
    const output = memory();
    const stop = start(output);
    expect(stop).toBeDefined();
    await stop?.();
    expect(output.destination.writableFinished).toBe(true);
    expect(output.lines()).toMatchObject([{ type: 'header', commit: 'abcdef1' }]);
    expect(captureInstalled()).toBe(false);
    emitUncaught(new Error('after stop'));
    expect(output.errors).toEqual([]);
  });

  it('reports an output that failed while the config was loading, and stays off', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const output = memory();
    start(output);
    output.destination.destroy(new Error('the worker is gone'));
    await vi.waitFor(() => expect(stderr).toHaveBeenCalled(), WAIT);
    expect(stderr.mock.calls.map(([text]) => text)).toEqual([
      '[pharn-node-diagnostics] agent disabled: the worker is gone\n',
    ]);
    expect(captureInstalled()).toBe(false);
  });

  it('never opens the output when the environment turns the agent off', () => {
    const open = vi.fn(memory);
    for (const [name, value] of [
      ['PHARN_NODE_DIAGNOSTICS_ENABLED', '0'],
      ['PHARN_NODE_DIAGNOSTICS_OUTPUT', 'none'],
    ] as const) {
      vi.stubEnv(name, value);
      expect(startAgent(open)).toBeUndefined();
      vi.unstubAllEnvs();
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('a claimed agent is not started again by startAgentOnce', () => {
    expect(claimAgent()).toBe(true);
    expect(claimAgent()).toBe(false);
    startAgentOnce();
    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(0);
  });
});
