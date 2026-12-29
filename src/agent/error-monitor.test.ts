import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { channel, hasSubscribers } from 'node:diagnostics_channel';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { afterAll, describe, expect, it } from 'vitest';
import { runInTrace } from './context.js';
import { createErrorMonitor, errorOrigin, writeLineSync } from './error-monitor.js';
import type { ErrorRecord } from './error-record.js';

const dir = mkdtempSync(join(tmpdir(), 'pharn-node-diagnostics-error-monitor-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function readLines(file: string): ErrorRecord[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as ErrorRecord);
}

/** Calls the monitor listeners as Node does, without failing the test process. */
function emitMonitor(error: unknown, origin: string): void {
  process.emit(
    'uncaughtExceptionMonitor',
    error as Error,
    origin as NodeJS.UncaughtExceptionOrigin,
  );
}

describe('error monitor', () => {
  it('maps Node origins to error-line origins', () => {
    expect(errorOrigin('uncaughtException')).toBe('uncaught');
    expect(errorOrigin('unhandledRejection')).toBe('rejection');
  });

  it('appends one line per error to a file output, created with mode 0600, carrying the trace id', () => {
    const file = join(dir, 'errors.ndjson');
    const monitor = createErrorMonitor(() => {
      throw new Error('no failure expected');
    });
    try {
      monitor.setTarget({ output: file, stdout: new PassThrough(), includeMessage: false });
      runInTrace({ traceId: 'b'.repeat(32), route: () => '/users/:id' }, () => {
        emitMonitor(new RangeError('bad'), 'uncaughtException');
      });
      emitMonitor(new Error('later'), 'unhandledRejection');
    } finally {
      monitor.remove();
    }
    const [first, second] = readLines(file);
    expect(first).toMatchObject({
      type: 'error',
      pid: process.pid,
      origin: 'uncaught',
      class: 'RangeError',
      traceId: 'b'.repeat(32),
      route: '/users/:id',
    });
    expect(first?.frames.length).toBeGreaterThan(0);
    expect(first).not.toHaveProperty('message');
    expect(second).toMatchObject({ origin: 'rejection', class: 'Error' });
    expect(second).not.toHaveProperty('traceId');
    expect(second).not.toHaveProperty('route');
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('carries the message when the target asks for it, and writes nothing without a target or once removed', () => {
    const file = join(dir, 'messages.ndjson');
    const monitor = createErrorMonitor(() => undefined);
    emitMonitor(new Error('before'), 'uncaughtException');
    monitor.setTarget({ output: file, stdout: new PassThrough(), includeMessage: true });
    emitMonitor(new Error('during'), 'uncaughtException');
    monitor.remove();
    emitMonitor(new Error('after'), 'uncaughtException');
    expect(readLines(file).map((line) => line.message)).toEqual(['during']);
  });

  it('hands a record target the record itself, before the listener returns', () => {
    const records: ErrorRecord[] = [];
    const monitor = createErrorMonitor(() => {
      throw new Error('no failure expected');
    });
    try {
      monitor.setTarget({ record: (record) => records.push(record), includeMessage: false });
      emitMonitor(new RangeError('bad'), 'unhandledRejection');
      expect(records).toMatchObject([{ type: 'error', origin: 'rejection', class: 'RangeError' }]);
      expect(records[0]).not.toHaveProperty('message');
    } finally {
      monitor.remove();
    }
  });

  it('reports a write that fails, once per failure, and never throws', () => {
    const failures: unknown[] = [];
    const monitor = createErrorMonitor((err) => {
      failures.push(err);
      throw new Error('a throwing reporter is contained too');
    });
    try {
      monitor.setTarget({
        output: join(dir, 'missing', 'dir', 'x.ndjson'),
        stdout: new PassThrough(),
        includeMessage: false,
      });
      expect(() => {
        emitMonitor(new Error('x'), 'uncaughtException');
      }).not.toThrow();
    } finally {
      monitor.remove();
    }
    expect(failures).toHaveLength(1);
  });

  it('on stdout, queues the line behind a writer without writeNow (process.stdout) that still holds bytes', () => {
    const stdout = new PassThrough({ highWaterMark: 1 });
    stdout.write('pending\n');
    expect(stdout.writableLength).toBeGreaterThan(0);
    writeLineSync({ output: 'stdout', stdout, includeMessage: false }, '{"type":"error"}\n');
    expect(String(stdout.read())).toBe('pending\n{"type":"error"}\n');
  });
});

describe('error monitor — worker threads', () => {
  const failing = join(dir, 'failing-worker.mjs');
  writeFileSync(
    failing,
    `import { workerData } from 'node:worker_threads';
throw workerData === 'text' ? 'text' : new RangeError('in the worker', { cause: new TypeError('x') });
`,
  );

  /** A monitor writing to a new file, and the failures it reported. */
  function monitorOn(name: string) {
    const failures: unknown[] = [];
    const file = join(dir, name);
    const monitor = createErrorMonitor((err) => failures.push(err));
    monitor.setTarget({ output: file, stdout: new PassThrough(), includeMessage: false });
    return { monitor, file, failures };
  }

  /** Runs the failing worker with an `error` listener and returns the error the listener got. */
  function failOnce(workerData?: string): Promise<{ worker: Worker; error: unknown }> {
    return new Promise((resolve) => {
      const worker = new Worker(failing, { workerData });
      worker.once('error', (error: unknown) => resolve({ worker, error }));
    });
  }

  it('writes one uncaught line for a worker error the app listens for, with the worker’s frames', async () => {
    const { monitor, file, failures } = monitorOn('worker.ndjson');
    try {
      const { error } = await failOnce();
      expect(error).toBeInstanceOf(RangeError);
      // The listener passes it on: the same object reaches the process-wide monitor.
      emitMonitor(error, 'uncaughtException');
      emitMonitor(error, 'unhandledRejection');
      // Another error is still written.
      emitMonitor(new SyntaxError('x'), 'uncaughtException');
      await failOnce('text');
    } finally {
      monitor.remove();
    }
    const lines = readLines(file);
    expect(lines.map((line) => [line.class, line.origin])).toEqual([
      ['RangeError', 'uncaught'],
      ['SyntaxError', 'uncaught'],
      ['string', 'uncaught'],
    ]);
    expect(lines[0]).toMatchObject({ pid: process.pid, causes: ['TypeError'] });
    expect(lines[0]?.frames[0]).toMatchObject({ line: 2 });
    expect(lines[0]?.frames[0]?.file).toContain('failing-worker.mjs');
    expect(failures).toEqual([]);
  });

  it('adds no error listener to a worker, and leaves one without a listener to the process-wide monitor', async () => {
    const { monitor, file } = monitorOn('no-listener.ndjson');
    try {
      const { worker, error } = await failOnce();
      // `once` has removed the app's listener: none is left, so none is Pharn Node Diagnostics'.
      expect(worker.listenerCount('error')).toBe(0);
      expect(() => worker.emit('error', error)).toThrow(RangeError);
    } finally {
      monitor.remove();
    }
    expect(readLines(file)).toHaveLength(1);
  });

  it('writes nothing for a worker already created once removed, and stops watching new ones', async () => {
    const { monitor, file, failures } = monitorOn('removed.ndjson');
    const early = failOnce();
    monitor.remove();
    await early;
    expect(hasSubscribers('worker_threads')).toBe(false);
    await failOnce();
    expect(existsSync(file)).toBe(false);
    expect(failures).toEqual([]);
  });

  it('writes nothing without a target, and contains a write that fails', async () => {
    const failures: unknown[] = [];
    const monitor = createErrorMonitor((err) => failures.push(err));
    try {
      await failOnce();
      expect(failures).toEqual([]);
      const output = join(dir, 'missing', 'dir', 'x.ndjson');
      monitor.setTarget({ output, stdout: new PassThrough(), includeMessage: false });
      await failOnce();
      expect(failures).toHaveLength(1);
      // A message that is not Node's is a reported failure, never a throw into `new Worker()`.
      channel('worker_threads').publish({});
      expect(failures).toHaveLength(2);
    } finally {
      monitor.remove();
    }
  });
});
