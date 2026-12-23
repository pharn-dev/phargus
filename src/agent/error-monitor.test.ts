import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { runInTrace } from './context.js';
import { createErrorMonitor, errorOrigin, writeLineSync } from './error-monitor.js';
import type { ErrorRecord } from './error-record.js';

const dir = mkdtempSync(join(tmpdir(), 'phargus-error-monitor-'));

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
