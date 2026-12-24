import { count, flush, report } from './in-process.js';
import { takeError, type ErrorReporterOptions } from './next.js';

// The in-process reporters of the pharn.dev link for a serverless function without Next.js (CORE-1152),
// AWS Lambda first. Lambda freezes the instance once the handler's promise settles and offers no
// `waitUntil`, so what an invocation sends is waited for before that: by the wrapper, or by
// `reportError` where there is none. Nothing here imports from AWS: a handler is any async function,
// and the context is known by its `getRemainingTimeInMillis`. Importing this file starts nothing: no
// sampler, no request tracing, no timer.

/**
 * What the wait leaves of the invocation's time, in ms. Lambda's default timeout is 3 s and a send's
 * is 5 s, so a wait without this end would let a hung intake fail a healthy invocation.
 */
const RESERVE_MS = 500;

/** The longest delay a Node timer takes, in ms. A longer one fires after 1 ms, with a warning. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

type TimedContext = { getRemainingTimeInMillis: () => number };

function isTimedContext(arg: unknown): arg is TimedContext {
  return (
    typeof arg === 'object' &&
    arg !== null &&
    typeof (arg as Partial<TimedContext>).getRemainingTimeInMillis === 'function'
  );
}

/**
 * How long this invocation may wait for its sends, or undefined when no argument tells. Every argument
 * is looked at: a streaming handler takes `(event, responseStream, context)`.
 */
function timeLeft(args: readonly unknown[]): number | undefined {
  try {
    const remaining = args.find(isTimedContext)?.getRemainingTimeInMillis();
    // Not finite, or more than a timer can take: no limit, the send's own timeout is the bound.
    return typeof remaining === 'number' &&
      Number.isFinite(remaining) &&
      remaining <= MAX_TIMER_DELAY_MS
      ? Math.max(0, remaining - RESERVE_MS)
      : undefined;
  } catch {
    // A context that cannot tell: the send's own timeout is the bound.
    return undefined;
  }
}

/** Waits for the sends in flight. Never rejects: that would replace the handler's own outcome. */
async function settle(args: readonly unknown[], options: ErrorReporterOptions): Promise<void> {
  try {
    await flush(timeLeft(args));
  } catch (failure) {
    report(`waiting for a send failed: ${String(failure)}`, options.onError);
  }
}

/**
 * Wrapped handlers running now. While there is one, `reportError` leaves the wait to the wrapper,
 * which knows the time left.
 */
let running = 0;

/**
 * Report one error from a serverless function to pharn.dev, for a handler that catches its errors
 * itself. It sends what `reportNextError` sends: the allow-listed payload (`docs/schema/`), origin
 * `handled`, never the message, the event or the context. Nothing is sent without a key.
 *
 * The promise never rejects. It resolves once the send has ended, which can take up to `timeoutMs`:
 * on AWS Lambda await it before the handler returns, or the instance is frozen mid-send. Where the
 * platform has a `waitUntil` the send is also handed to it.
 *
 * Inside a handler wrapped with `wrapHandler` the promise resolves at once and the wrapper waits for
 * the send, within the time the context says is left. Report an error there or throw it, not both:
 * that counts it twice.
 */
export async function reportError(
  error: unknown,
  options: ErrorReporterOptions = {},
): Promise<void> {
  takeError(error, options);
  // Not inside a wrapped handler: a hung intake must not use up the time the handler still needs.
  if (running === 0) await settle([], options);
}

/**
 * Wrap an async serverless handler, such as AWS Lambda's: every invocation is counted, so pharn.dev has
 * an error rate for the commit, and an error the handler throws is reported as `reportError` does. The
 * result or the thrown value passes through unchanged, whatever happens to the send. Nothing of the
 * event or the context is sent; of the context only `getRemainingTimeInMillis` is called.
 *
 * Counts leave as `countRequest`'s do: with the next error's request, or on their own by an invocation
 * counted a minute or more after the first unsent one. Do not call `countRequest` inside a wrapped
 * handler: the invocation would be counted twice. An invocation that sends waits for the send, at most
 * `timeoutMs` and at most the time the context says is left less 500 ms; any other waits only for a
 * send an earlier invocation left unfinished, within the same limits.
 *
 * Async handlers only: one that answers through a callback has not finished when it returns.
 */
export function wrapHandler<Args extends unknown[], Result>(
  handler: (...args: Args) => Promise<Result>,
  options: ErrorReporterOptions = {},
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    count(options);
    running += 1;
    try {
      return await handler(...args);
    } catch (error) {
      takeError(error, options);
      throw error;
    } finally {
      running -= 1;
      await settle(args, options);
    }
  };
}
