import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { errorMonitor } from 'node:events';
import { appendFileSync, writeSync } from 'node:fs';
import type { Writable } from 'node:stream';
import type { Worker } from 'node:worker_threads';
import { currentRoute, currentTraceId } from './context.js';
import { buildErrorRecord, type ErrorOrigin, type ErrorRecord } from './error-record.js';
import { encodeNdjsonLine } from './ndjson-exporter.js';

/**
 * The agent's writer on stdout. Only the agent's own descriptor writer (`createFdOutput`) has
 * `writeNow`: it writes `data` to that descriptor before returning, landing between two of the
 * writer's lines even while it holds queued ones, and returns false (writing nothing) when it has
 * a line only part-written.
 */
export type StdoutWriter = Writable & { writeNow?: (data: Buffer) => boolean };

/** Where an error line goes, and whether it carries the message. */
export type LineTarget = {
  /** 'stdout' or an absolute file path, as in the agent config's `output`. */
  output: string;
  /** For 'stdout': the agent's writer on stdout, whose queued bytes a line must not cut into. */
  stdout: StdoutWriter;
  includeMessage: boolean;
};

/** The in-process mode: takes the record itself, before returning, instead of a line. */
export type RecordTarget = {
  record: (record: ErrorRecord) => void;
  includeMessage: boolean;
};

export type ErrorTarget = LineTarget | RecordTarget;

/** Times a write that stdout refuses with EAGAIN (a full pipe) is tried again, 1 ms apart. */
export const STDOUT_RETRIES = 100;

const retryWait = new Int32Array(new SharedArrayBuffer(4));

function errorCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
}

/** Write all of `data` to `fd` now; a full non-blocking pipe is retried at most STDOUT_RETRIES times. */
export function writeFdSync(fd: number, data: Buffer): void {
  let offset = 0;
  let retries = 0;
  while (offset < data.length) {
    try {
      offset += writeSync(fd, data, offset);
    } catch (err) {
      if (errorCode(err) !== 'EAGAIN' || retries >= STDOUT_RETRIES) {
        throw err;
      }
      retries += 1;
      Atomics.wait(retryWait, 0, 0, 1);
    }
  }
}

/**
 * Write one NDJSON line before returning, since the process may exit right after. A file output is
 * appended to with `appendFileSync` (mode 0600 if it creates the file). On stdout the line goes
 * straight to fd 1 when the agent's stdout writer holds nothing. When it still holds queued bytes,
 * the agent's own descriptor writer writes the line now, between two of its lines (`writeNow`).
 * Otherwise (`process.stdout`, whose queued bytes Node holds, or a line part-written) a direct
 * write could land inside a half-written line, so the line is queued behind them instead.
 */
export function writeLineSync(target: LineTarget, line: string): void {
  if (target.output !== 'stdout') {
    appendFileSync(target.output, line, { mode: 0o600 });
    return;
  }
  const data = Buffer.from(line, 'utf8');
  const stdout = target.stdout;
  if (stdout.writableLength === 0) {
    writeFdSync(1, data);
    return;
  }
  if (stdout.writeNow?.(data) === true) {
    return;
  }
  stdout.write(data);
}

function deliver(target: ErrorTarget, record: ErrorRecord): void {
  if ('record' in target) {
    target.record(record);
  } else {
    writeLineSync(target, encodeNdjsonLine(record));
  }
}

/** Node's `origin` argument of `uncaughtExceptionMonitor`, as an error line's `origin`. */
export function errorOrigin(nodeOrigin: string): ErrorOrigin {
  return nodeOrigin === 'unhandledRejection' ? 'rejection' : 'uncaught';
}

export type ErrorMonitor = {
  /** Where the next error line goes; undefined records nothing. */
  setTarget(target: ErrorTarget | undefined): void;
  /** Remove the listeners; the ones on workers already created stay and do nothing. */
  remove(): void;
};

/** Node publishes `{ worker }` here from the `Worker` constructor, before the app has the worker. */
const WORKER_CHANNEL = 'worker_threads';

/**
 * Listen on `uncaughtExceptionMonitor`: it runs before Node decides whether the
 * process dies, and a listener on it changes nothing about that decision, the exit code or what
 * Node prints. `uncaughtException` and `unhandledRejection` listeners would. Each call writes one
 * error line synchronously. A failure to build or write it goes to `onFailure` and never throws.
 *
 * An error that ends a worker thread arrives there too when the worker has no `error` listener. With
 * one, Node hands the error to the app alone, so each new worker also gets an `events.errorMonitor`
 * listener, which runs before the app's and changes nothing about how the error is handled. When the
 * app's listener throws the error on, the same object reaches both: only the first writes a line.
 */
export function createErrorMonitor(onFailure: (err: unknown) => void): ErrorMonitor {
  let target: ErrorTarget | undefined;
  /** The errors written from a worker's own event. */
  const fromWorkers = new WeakSet<object>();

  /** A throw here would reach Node's fatal-exception path or the app's `new Worker()`. */
  const contain = (work: () => void): void => {
    try {
      work();
    } catch (err) {
      try {
        onFailure(err);
      } catch {
        // A failure report must never throw there either.
      }
    }
  };
  const write = (to: ErrorTarget, error: unknown, origin: ErrorOrigin): void => {
    const record = buildErrorRecord(error, {
      origin,
      pid: process.pid,
      timestamp: Date.now(),
      traceId: currentTraceId(),
      route: currentRoute(),
      includeMessage: to.includeMessage,
    });
    deliver(to, record);
  };
  const onUncaught = (error: unknown, origin: string): void => {
    contain(() => {
      // `has` is false for a thrown value that is not an object.
      if (target !== undefined && !fromWorkers.has(error as object)) {
        write(target, error, errorOrigin(origin));
      }
    });
  };
  const onWorker = (message: unknown): void => {
    contain(() => {
      const { worker } = message as { worker: Worker };
      worker.on(errorMonitor, (error: unknown) => {
        contain(() => {
          // Without an `error` listener Node throws the error on the main thread: `onUncaught` has it.
          if (target === undefined || worker.listenerCount('error') === 0) {
            return;
          }
          if (typeof error === 'object' && error !== null) {
            fromWorkers.add(error);
          }
          write(target, error, 'uncaught');
        });
      });
    });
  };
  process.on('uncaughtExceptionMonitor', onUncaught);
  subscribe(WORKER_CHANNEL, onWorker);
  return {
    setTarget(next: ErrorTarget | undefined): void {
      target = next;
    },
    remove(): void {
      target = undefined;
      process.off('uncaughtExceptionMonitor', onUncaught);
      unsubscribe(WORKER_CHANNEL, onWorker);
    },
  };
}
