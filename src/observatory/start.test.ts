import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimAgent } from '../agent/auto-start.js';
import { capturesErrors, setCaptureErrorSink } from '../agent/capture-error.js';
import { disable } from '../agent/http-tracing.js';
import { setRecordRouteSink } from '../agent/record-route.js';
import { stopRequestCounter } from '../agent/request-counter.js';
import { reportNextError } from '../pharn/next.js';
import { observatoryRuns } from '../shared/observatory-mark.js';
import { FakeWorker } from './fixtures/fake-worker.js';
import { close, startObservatory } from './start.js';

const thread = vi.hoisted(() => ({ main: true }));

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  const { FakeWorker: Worker } = await import('./fixtures/fake-worker.js');
  return {
    ...actual,
    Worker,
    get isMainThread() {
      return thread.main;
    },
  };
});

const AGENT_KEY = Symbol.for('pharn-node-diagnostics.agent');
const OBSERVATORY_KEY = Symbol.for('pharn-node-diagnostics.observatory');
const MARK_KEY = Symbol.for('pharn-node-diagnostics.observatory.runs');
const globals = globalThis as Record<symbol, unknown>;

let stderr: string[] = [];
let exitListenersBefore: NodeJS.ExitListener[] = [];

beforeEach(() => {
  thread.main = true;
  FakeWorker.created = [];
  stderr = [];
  exitListenersBefore = process.listeners('exit');
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    stderr.push(String(text));
    return true;
  });
  vi.spyOn(process.stdout, 'write');
  vi.spyOn(globalThis, 'fetch');
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', '');
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_URL', 'http://127.0.0.1:9/');
});

afterEach(() => {
  expect(process.stdout.write).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const listener of process.listeners('exit')) {
    if (!exitListenersBefore.includes(listener)) process.off('exit', listener);
  }
  process.removeAllListeners('uncaughtExceptionMonitor');
  setCaptureErrorSink(undefined);
  setRecordRouteSink(undefined);
  disable();
  stopRequestCounter();
  Reflect.deleteProperty(globals, AGENT_KEY);
  Reflect.deleteProperty(globals, OBSERVATORY_KEY);
  Reflect.deleteProperty(globals, MARK_KEY);
});

describe('startObservatory', () => {
  it('without a key starts no worker, and claims the agent so that nothing writes to stdout', async () => {
    startObservatory();
    expect(FakeWorker.created).toEqual([]);
    expect(stderr).toEqual([
      '[pharn-node-diagnostics] PHARN_NODE_DIAGNOSTICS_PHARN_KEY is not set: the observatory is off and nothing is sent\n',
    ]);
    expect(claimAgent()).toBe(false);
    // `reportNextError` still sends: nothing here does (CORE-1151).
    expect(observatoryRuns()).toBe(false);
    await expect(close()).resolves.toBeUndefined();
  });

  it('with a key starts one worker, also when it is loaded twice, and close() ends it', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', 'test-key');
    startObservatory();
    startObservatory();
    expect(FakeWorker.created).toHaveLength(1);
    expect(observatoryRuns()).toBe(true);
    expect(stderr).toEqual([]);
    const [worker] = FakeWorker.created;
    const closed = close();
    await vi.waitFor(() => expect(worker?.ended).toBe(true), 5000);
    worker?.finish();
    await closed;
    await close();
    expect(stderr).toEqual([]);
  });

  it('a worker that fails turns the agent off with one line, and close() still resolves', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', 'test-key');
    startObservatory();
    FakeWorker.created[0]?.emit('error', new Error('no memory'));
    await vi.waitFor(() => expect(stderr).toHaveLength(1), 5000);
    expect(stderr).toEqual([
      "[pharn-node-diagnostics] agent disabled: the observatory's worker thread failed: no memory\n",
    ]);
    await expect(close()).resolves.toBeUndefined();
  });

  it('once its worker has failed, reportNextError sends the error itself (CORE-1151)', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', 'test-key');
    const fetched = vi.mocked(globalThis.fetch);
    fetched.mockResolvedValue(new Response(null, { status: 202 }));
    startObservatory();
    await vi.waitFor(() => expect(capturesErrors()).toBe(true), 5000);
    const [worker] = FakeWorker.created;
    worker?.emit('error', new Error('no memory'));
    await vi.waitFor(() => expect(capturesErrors()).toBe(false), 5000);
    expect(observatoryRuns()).toBe(true);

    reportNextError(new RangeError('after the failure'));
    await vi.waitFor(() => expect(fetched).toHaveBeenCalledTimes(1), 5000);
    expect(JSON.parse(String(fetched.mock.calls[0]?.[1]?.body))).toMatchObject({
      groups: [{ class: 'RangeError', origin: 'handled', count: 1 }],
    });
    expect(worker?.lines.filter((line) => line.includes('"type":"error"'))).toEqual([]);
    // Checked above; `afterEach` expects no other call.
    fetched.mockClear();
  });

  it('does nothing but warn when the agent entry was loaded first', () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', 'test-key');
    claimAgent();
    startObservatory();
    expect(FakeWorker.created).toEqual([]);
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(
      /^\[pharn-node-diagnostics\] warning: pharn-node-diagnostics\/agent was loaded first/,
    );
    expect(observatoryRuns()).toBe(false);
  });

  it('starts nothing when the agent is off in the environment', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', 'test-key');
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_ENABLED', '0');
    startObservatory();
    expect(FakeWorker.created).toEqual([]);
    expect(observatoryRuns()).toBe(false);
    await expect(close()).resolves.toBeUndefined();
  });

  it('does nothing in a worker thread of the app', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', 'test-key');
    thread.main = false;
    startObservatory();
    expect(FakeWorker.created).toEqual([]);
    expect(globals[OBSERVATORY_KEY]).toBeUndefined();
    expect(globals[AGENT_KEY]).toBeUndefined();
    expect(observatoryRuns()).toBe(false);
    expect(stderr).toEqual([]);
    await expect(close()).resolves.toBeUndefined();
  });
});
