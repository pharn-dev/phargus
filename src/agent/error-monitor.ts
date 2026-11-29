import { appendFileSync, writeSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { currentTraceId } from './context.js';
import { buildErrorRecord, type ErrorOrigin } from './error-record.js';
import { encodeNdjsonLine } from './ndjson-exporter.js';

/** Where an error line goes, and whether it carries the message. */
export type ErrorTarget = {
  /** 'stdout' or an absolute file path, as in the agent config's `output`. */
  output: string;
  /** For 'stdout': the agent's writer on stdout, whose queued bytes a line must not cut into. */
  stdout: Writable;
  includeMessage: boolean;
};

/** Times a write that stdout refuses with EAGAIN (a full pipe) is tried again, 1 ms apart. */
export const STDOUT_RETRIES = 100;

const retryWait = new Int32Array(new SharedArrayBuffer(4));

function errorCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
}

/** Write all of `data` to `fd` now; a full non-blocking pipe is retried at most STDOUT_RETRIES times. */
function writeFdSync(fd: number, data: Buffer): void {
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
 * straight to fd 1, unless the agent's own stdout writer still holds queued bytes: a direct write
 * could then land inside a line it has half written, so the line is queued behind them instead.
 */
export function writeLineSync(target: ErrorTarget, line: string): void {
  if (target.output !== 'stdout') {
    appendFileSync(target.output, line, { mode: 0o600 });
    return;
  }
  if (target.stdout.writableLength > 0) {
    target.stdout.write(line);
    return;
  }
  writeFdSync(1, Buffer.from(line, 'utf8'));
}

/** Node's `origin` argument of `uncaughtExceptionMonitor`, as an error line's `origin`. */
export function errorOrigin(nodeOrigin: string): ErrorOrigin {
  return nodeOrigin === 'unhandledRejection' ? 'rejection' : 'uncaught';
}

export type ErrorMonitor = {
  /** Where the next error line goes; undefined records nothing. */
  setTarget(target: ErrorTarget | undefined): void;
  /** Remove the listener. */
  remove(): void;
};

/**
 * Listen on `uncaughtExceptionMonitor`, and only there: it runs before Node decides whether the
 * process dies, and a listener on it changes nothing about that decision, the exit code or what
 * Node prints. `uncaughtException` and `unhandledRejection` listeners would. Each call writes one
 * error line synchronously. A failure to build or write it goes to `onFailure` and never throws.
 */
export function createErrorMonitor(onFailure: (err: unknown) => void): ErrorMonitor {
  let target: ErrorTarget | undefined;
  const listener = (error: unknown, origin: string): void => {
    const current = target;
    if (current === undefined) {
      return;
    }
    try {
      const record = buildErrorRecord(error, {
        origin: errorOrigin(origin),
        pid: process.pid,
        timestamp: Date.now(),
        traceId: currentTraceId(),
        includeMessage: current.includeMessage,
      });
      writeLineSync(current, encodeNdjsonLine(record));
    } catch (err) {
      try {
        onFailure(err);
      } catch {
        // A failure report must never throw into Node's fatal-exception path.
      }
    }
  };
  process.on('uncaughtExceptionMonitor', listener);
  return {
    setTarget(next: ErrorTarget | undefined): void {
      target = next;
    },
    remove(): void {
      target = undefined;
      process.off('uncaughtExceptionMonitor', listener);
    },
  };
}
