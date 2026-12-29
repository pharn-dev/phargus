// `captureError`: an error the application caught (a framework's error handler answering 500)
// handed to the agent, which writes it as an `error` line with origin `handled`. The call costs
// nothing until it is made: no request path is patched for it.
import { performance } from 'node:perf_hooks';
import { currentTrace, routeOf, traceIdOf, type TraceStore } from './context.js';
import { buildErrorRecord, type ErrorRecord } from './error-record.js';

/**
 * Most handled-error lines written in one second; further calls in that second write nothing and
 * are counted in the sample line's `dropped.errors`.
 */
export const HANDLED_ERRORS_PER_SECOND = 10;

const RATE_WINDOW_MS = 1000;

// On globalThis, so a copy of this module loaded through the other format (`require` next to an
// `import`) reaches the agent the first copy started.
const SINK_KEY = Symbol.for('pharn-node-diagnostics.captureError');

type Sink = (error: unknown, request?: object) => void;
type SinkGlobal = { [SINK_KEY]?: Sink };

/**
 * Record an error the application handled, as one `error` line with origin `handled` and the trace
 * id of the current request, if any. The same error object is written once per request or
 * `runWithTrace` call, so app code and a framework integration can both report it. Accepts any value
 * and never throws. Does nothing while the agent is not running (not imported, disabled, in a
 * worker thread, or before it has opened its output).
 */
export function captureError(error: unknown): void {
  send(error);
}

/**
 * Internal, for framework integrations: `captureError` for an error caught while serving `request`
 * (the object the HTTP server emitted). The line belongs to that request's trace, whatever
 * async context the framework reports from. Once the request's span is written, the current trace is
 * used. An agent of an older version ignores `request`.
 * A client error (`isClientError`) is left out: any client can cause those at will, and they would use
 * up the lines a second that server errors need.
 */
export function captureRequestError(error: unknown, request: object): void {
  if (!isClientError(error)) {
    send(error, request);
  }
}

/**
 * Whether the error's `statusCode` or `status` is an integer from 400 to 499. Express and Fastify
 * take the status of their default answer from these.
 */
function isClientError(error: unknown): boolean {
  try {
    const { statusCode, status } = error as { statusCode?: unknown; status?: unknown };
    return [statusCode, status].some(
      (code) => typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 499,
    );
  } catch {
    // `null` and `undefined` have no properties, and a getter or a Proxy can throw: report those.
    return false;
  }
}

function send(error: unknown, request?: object): void {
  try {
    const sink = (globalThis as SinkGlobal)[SINK_KEY];
    if (typeof sink === 'function') {
      sink(error, request);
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

/**
 * Internal: whether an agent takes errors in this process now. False before it has opened its output
 * and once it has stopped or turned itself off.
 */
export function capturesErrors(): boolean {
  return typeof (globalThis as SinkGlobal)[SINK_KEY] === 'function';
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
   * Write one handled error of `trace` (the current one by default) unless this second's cap is
   * reached; then count it as dropped. An error object is taken once per request or `runWithTrace`
   * call: a repeat is neither written nor counted.
   */
  record(error: unknown, trace?: TraceStore): void;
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
  // The error objects taken in each trace. Keyed by the trace, so an error the app holds keeps no
  // trace alive, and by the trace itself, not its id: requests continuing one `traceparent` share it.
  const seen = new WeakMap<TraceStore, WeakSet<object>>();
  let windowStart = Number.NEGATIVE_INFINITY;
  let written = 0;
  let dropped = 0;
  return {
    record(error: unknown, trace: TraceStore | undefined = currentTrace()): void {
      if (
        trace !== undefined &&
        ((typeof error === 'object' && error !== null) || typeof error === 'function')
      ) {
        let errors = seen.get(trace);
        if (errors === undefined) {
          errors = new WeakSet();
          seen.set(trace, errors);
        }
        if (errors.has(error)) {
          return;
        }
        errors.add(error);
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
          traceId: traceIdOf(trace),
          route: routeOf(trace),
          includeMessage: options.includeMessage,
        }),
      );
    },
    get dropped(): number {
      return dropped;
    },
  };
}
