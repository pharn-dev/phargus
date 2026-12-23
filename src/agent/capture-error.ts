// `captureError`: an error the application caught (a framework's error handler answering 500)
// handed to the agent, which writes it as an `error` line with origin `handled`. The call costs
// nothing until it is made: no request path is patched for it.
import { performance } from 'node:perf_hooks';
import { currentRoute, currentTrace, type TraceStore } from './context.js';
import { buildErrorRecord, type ErrorRecord } from './error-record.js';

/**
 * Most handled-error lines written in one second; further calls in that second write nothing and
 * are counted in the sample line's `dropped.errors`.
 */
export const HANDLED_ERRORS_PER_SECOND = 10;

const RATE_WINDOW_MS = 1000;

// On globalThis, so a copy of this module loaded through the other format (`require` next to an
// `import`) reaches the agent the first copy started.
const SINK_KEY = Symbol.for('phargus.captureError');

type Sink = (error: unknown) => void;
type SinkGlobal = { [SINK_KEY]?: Sink };

/**
 * Record an error the application handled, as one `error` line with origin `handled` and the trace
 * id of the current request, if any. The same error object passed again in one request is written
 * once, so app code and a framework integration can both report it. Accepts any value and never
 * throws. Does nothing while the agent is not running (not imported, disabled, in a worker thread,
 * or before it has opened its output).
 */
export function captureError(error: unknown): void {
  try {
    const sink = (globalThis as SinkGlobal)[SINK_KEY];
    if (typeof sink === 'function') {
      sink(error);
    }
  } catch {
    // captureError is called from error handlers: it must never throw into one.
  }
}

/** Internal: where captureError sends errors; undefined makes it a no-op again. */
export function setCaptureErrorSink(sink: Sink | undefined): void {
  const g = globalThis as SinkGlobal;
  if (sink === undefined) {
    delete g[SINK_KEY];
  } else {
    g[SINK_KEY] = sink;
  }
}

export type HandledErrorRecorderOptions = {
  /** Writes one record; the agent's non-blocking output queue. */
  write(record: ErrorRecord): void;
  /** Whether a record carries the message. */
  includeMessage: boolean;
  /** Monotonic clock in ms; `performance.now` by default. */
  now?: () => number;
};

export type HandledErrorRecorder = {
  /**
   * Write one handled error unless this second's cap is reached; then count it as dropped. An error
   * object already seen in the current trace is neither written nor counted.
   */
  record(error: unknown): void;
  /** Integer count of handled errors not written because of the cap, since the start. */
  readonly dropped: number;
};

/**
 * Rate-capped writer of handled errors: at most HANDLED_ERRORS_PER_SECOND records in each
 * one-second window, which opens at the first call after the previous window ended. A call past
 * the cap only increments `dropped` (saturating), so a hot loop costs a counter per call.
 */
export function createHandledErrorRecorder(
  options: HandledErrorRecorderOptions,
): HandledErrorRecorder {
  const now = options.now ?? ((): number => performance.now());
  // Each error object's last trace. Keyed by the trace itself, not its id: requests continuing one
  // `traceparent` share an id, and an error object the app reuses counts once in each of them.
  const seen = new WeakMap<object, TraceStore>();
  let windowStart = Number.NEGATIVE_INFINITY;
  let written = 0;
  let dropped = 0;
  return {
    record(error: unknown): void {
      const trace = currentTrace();
      if (trace !== undefined && typeof error === 'object' && error !== null) {
        if (seen.get(error) === trace) {
          return;
        }
        seen.set(error, trace);
      }
      const at = now();
      if (at - windowStart >= RATE_WINDOW_MS || at < windowStart) {
        windowStart = at;
        written = 0;
      }
      if (written >= HANDLED_ERRORS_PER_SECOND) {
        if (dropped < Number.MAX_SAFE_INTEGER) {
          dropped += 1;
        }
        return;
      }
      written += 1;
      options.write(
        buildErrorRecord(error, {
          origin: 'handled',
          pid: process.pid,
          timestamp: Date.now(),
          traceId: trace?.traceId,
          route: currentRoute(),
          includeMessage: options.includeMessage,
        }),
      );
    },
    get dropped(): number {
      return dropped;
    },
  };
}
