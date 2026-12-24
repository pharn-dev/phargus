import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecord } from '../agent/error-record.js';
import type { InProcessOutput } from '../agent/auto-start.js';
import { FakeWorker } from './fixtures/fake-worker.js';
import { NOT_SENT, SENT, type WorkerInput } from './protocol.js';
import {
  CLOSE_TIMEOUT_MS,
  EXIT_FLUSH_MS,
  MAX_QUEUED_LINES,
  openWorkerOutput,
} from './worker-output.js';

// The main thread's side against a worker that answers only when told to. The real worker is in
// worker-output.integration.test.ts.

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  const { FakeWorker: Worker } = await import('./fixtures/fake-worker.js');
  return { ...actual, Worker };
});

const SETTINGS = { key: 'k', schemaVersion: 1, repoRoot: '/app' } as const;
const UNSENT = 'not every error and request count of the last seconds could be sent';

let reports: string[] = [];
let exitListenersBefore: NodeJS.ExitListener[] = [];

beforeEach(() => {
  reports = [];
  FakeWorker.created = [];
  exitListenersBefore = process.listeners('exit');
});

function exitListeners(): NodeJS.ExitListener[] {
  return process.listeners('exit').filter((listener) => !exitListenersBefore.includes(listener));
}

afterEach(() => {
  for (const listener of exitListeners()) process.off('exit', listener);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function open(): { output: InProcessOutput; worker: FakeWorker } {
  const output = openWorkerOutput(SETTINGS, (message) => reports.push(message), '/worker.js');
  const worker = FakeWorker.created.at(-1);
  if (worker === undefined) throw new Error('no worker was started');
  return { output, worker };
}

function record(index: number): ErrorRecord {
  return {
    type: 'error',
    pid: process.pid,
    timestamp: index,
    class: 'Error',
    origin: 'uncaught',
    frames: [],
  };
}

function timestamps(worker: FakeWorker): number[] {
  return worker.lines.map((line) => (JSON.parse(line) as ErrorRecord).timestamp);
}

/** Runs the exit listener as a process that is about to end does; returns how long it blocked. */
function emitExit(): number {
  const [listener] = exitListeners();
  const before = performance.now();
  listener?.call(process, 0);
  return performance.now() - before;
}

/** The worker is done before the exit asks, so `emitExit` does not block. */
function alreadySent(worker: FakeWorker): void {
  Atomics.store((worker.options.workerData as WorkerInput).done, 0, SENT);
}

describe('openWorkerOutput', () => {
  it('starts one unref-ed worker with heap limits and without the preloads', () => {
    vi.stubEnv('NODE_OPTIONS', '--import=./setup.mjs');
    const { worker } = open();
    expect(FakeWorker.created).toHaveLength(1);
    expect(worker.refed).toBe(false);
    expect(worker.options).toMatchObject({
      env: { NODE_OPTIONS: '' },
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
      workerData: { settings: SETTINGS },
    });
  });

  it('posts one batch at a time and the next once the worker has taken it', () => {
    const { output, worker } = open();
    for (const index of [1, 2, 3]) output.onUncaughtError(record(index));
    expect(timestamps(worker)).toEqual([1]);
    worker.emit('message', 'taken');
    expect(timestamps(worker)).toEqual([1, 2, 3]);
    expect(worker.posted).toHaveLength(2);
    worker.emit('message', 'taken');
    expect(worker.posted).toHaveLength(2);
  });

  it('keeps the newest lines when the worker never answers, and says so once', () => {
    const { output, worker } = open();
    const total = MAX_QUEUED_LINES + 51;
    for (let index = 0; index < total; index += 1) output.onUncaughtError(record(index));
    expect(timestamps(worker)).toEqual([0]);
    expect(reports).toEqual([
      "warning: more than 256 lines wait for the observatory's worker thread; dropping the oldest",
    ]);
    worker.emit('message', 'taken');
    const kept = timestamps(worker).slice(1);
    expect(kept).toHaveLength(MAX_QUEUED_LINES);
    expect(kept[0]).toBe(total - MAX_QUEUED_LINES);
    expect(kept.at(-1)).toBe(total - 1);
  });

  it('says at the end how many lines were dropped, also when the rest was sent', () => {
    const { output, worker } = open();
    // One line is on its way and MAX_QUEUED_LINES wait, so 51 are dropped.
    const total = 1 + MAX_QUEUED_LINES + 51;
    for (let index = 0; index < total; index += 1) output.onUncaughtError(record(index));
    alreadySent(worker);
    emitExit();
    expect(reports.slice(1)).toEqual([
      "51 lines were dropped before the observatory's worker thread took them",
    ]);
  });

  it('posts nothing after the end', () => {
    const { output, worker } = open();
    alreadySent(worker);
    emitExit();
    output.onUncaughtError(record(1));
    expect(worker.posted).toEqual([{ end: true }]);
  });

  it('at exit posts what is queued and the end, waits at most EXIT_FLUSH_MS, and reports once', () => {
    const { output, worker } = open();
    output.onUncaughtError(record(1));
    output.onUncaughtError(record(2));
    const blockedMs = emitExit();
    expect(timestamps(worker)).toEqual([1, 2]);
    expect(worker.posted.at(-1)).toEqual({ end: true });
    expect(blockedMs).toBeGreaterThanOrEqual(EXIT_FLUSH_MS - 50);
    expect(blockedMs).toBeLessThan(EXIT_FLUSH_MS + 3000);
    expect(reports).toEqual([UNSENT]);
  });

  it('ending the output holds the process until the worker has ended, then lets go of the exit', async () => {
    const { output, worker } = open();
    output.destination.write('{"first":1}\n');
    const finished = vi.fn();
    output.destination.end(finished);
    await vi.waitFor(() => expect(worker.ended).toBe(true));
    expect(worker.refed).toBe(true);
    expect(worker.lines).toEqual(['{"first":1}']);
    expect(finished).not.toHaveBeenCalled();
    expect(exitListeners()).toHaveLength(1);
    worker.finish();
    await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(1));
    expect(exitListeners()).toEqual([]);
    expect(reports).toEqual([]);
  });

  it('reports an end after which something was not sent', async () => {
    const { output, worker } = open();
    output.destination.end();
    await vi.waitFor(() => expect(worker.ended).toBe(true));
    worker.finish(NOT_SENT);
    await vi.waitFor(() => expect(output.destination.writableFinished).toBe(true));
    expect(reports).toEqual([UNSENT]);
  });

  it('terminates a worker that does not end within CLOSE_TIMEOUT_MS', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { output, worker } = open();
    output.destination.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(worker.ended).toBe(true);
    vi.advanceTimersByTime(CLOSE_TIMEOUT_MS - 1);
    expect(worker.terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(worker.terminated).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(output.destination.writableFinished).toBe(true);
    expect(reports).toEqual([UNSENT]);
  });

  it.each([
    ['error', new Error('out of memory'), 'failed: out of memory'],
    ['exit', 1, 'exited with code 1'],
    ['messageerror', new Error('bad clone'), 'sent a message that could not be read: bad clone'],
  ] as const)('an early worker %s destroys the output with the reason', (event, value, reason) => {
    const { output, worker } = open();
    worker.emit(event, value);
    expect(output.destination.errored?.message).toBe(`the observatory's worker thread ${reason}`);
    expect(exitListeners()).toEqual([]);
  });
});
