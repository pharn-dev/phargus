import { appendFileSync, writeSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { currentRoute, currentTraceId } from './context.js';
import { buildErrorRecord, type ErrorOrigin } from './error-record.js';
import { encodeNdjsonLine } from './ndjson-exporter.js';

/**
 * The agent's writer on stdout. Only the agent's own descriptor writer (`createFdOutput`) has
 * `writeNow`: it writes `data` to that descriptor before returning, landing between two of the
 * writer's lines even while it holds queued ones, and returns false (writing nothing) when it has
 * a line only part-written.
 */
export type StdoutWriter = Writable & { writeNow?: (data: Buffer) => boolean };

/** Where an error line goes, and whether it carries the message. */
export type ErrorTarget = {
  /** 'stdout' or an absolute file path, as in the agent config's `output`. */
  output: string;
  /** For 'stdout': the agent's writer on stdout, whose queued bytes a line must not cut into. */
  stdout: StdoutWriter;
  includeMessage: boolean;
};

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
export function writeLineSync(target: ErrorTarget, line: string): void {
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
        route: currentRoute(),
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
