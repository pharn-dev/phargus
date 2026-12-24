import { createBoundedQueue } from '../agent/bounded-queue.js';
import { createBodyCompressor, postOtlpJson, type OtlpTarget } from './otlp-transport.js';

/**
 * One export call (a listener callback or an `export()` invocation). Every item of the call shares
 * the same object, so a call whose items are partly or wholly dropped is counted as one dropped
 * batch, once.
 */
type ExportCall = { dropped: boolean };

type PendingEntry<T> = { readonly item: T; readonly call: ExportCall };

export type OtlpBatchQueueOptions<T> = {
  /** Most items sent in one request. The effective size is `min(maxBatchSize, maxQueueSize)`. */
  maxBatchSize: number;
  /** Most items held pending; when full, the OLDEST pending item is dropped. */
  maxQueueSize: number;
  /** How long the oldest pending items wait for a full batch before they are sent anyway. */
  flushIntervalMs: number;
  /** Serialises one batch to an OTLP JSON body. A throw fails the whole batch. */
  encode: (batch: readonly T[]) => string;
  target: OtlpTarget;
  /** How long `close()` waits for pending items before dropping them and aborting the request. */
  closeTimeoutMs: number;
  /** Extra attempts after a retryable answer, a network error or a timeout. 0 sends once. */
  retries: number;
  /** Wait before the first retry, doubled for each later one, with jitter. */
  backoffMs: number;
  onError: ((error: Error) => void) | undefined;
};

export type OtlpBatchQueue<T> = {
  /**
   * Adds the items of one export call. Synchronous; never throws, never awaits. An empty call is
   * ignored. When the queue is full, the oldest pending items are dropped to make room.
   */
  push(batch: readonly T[]): void;
  /**
   * Resolves once the items pending at the call, and the request in flight, are done. Never
   * rejects for an export failure.
   */
  flush(): Promise<void>;
  /**
   * Stops accepting items, then flushes for at most `closeTimeoutMs`. When that elapses, the items
   * still pending are dropped (counted, reported once through `onError`) and the request in
   * flight is aborted (counted as failed). Idempotent.
   */
  close(): Promise<void>;
  /** Export calls that lost at least one item, each counted once. */
  readonly droppedBatches: number;
  /** Requests that failed, or whose items could not be encoded or compressed. */
  readonly failedBatches: number;
  /** Items dropped: evicted from a full queue, pushed after `close()`, or dropped by `close()`. */
  readonly droppedItems: number;
  /** Items the endpoint accepted whole (a 2xx answer with no `partialSuccess`). */
  readonly exportedItems: number;
  /** Batches a 2xx answer accepted with a populated `partialSuccess`; never retried. */
  readonly partialBatches: number;
  /** Spans, data points or log records the endpoint rejected in those answers, as it counted them. */
  readonly rejectedItems: number;
  /** Items in a failed request, or items that could not be encoded or compressed. */
  readonly failedItems: number;
};

/** At most one drop report per this long; the drops in between are aggregated into one. */
const DROP_REPORT_INTERVAL_MS = 1000;
/** The largest delay `setTimeout` accepts; a larger one would fire after 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/**
 * A bounded drop-oldest queue that batches items into OTLP requests, one request at a time. A
 * request is sent as soon as `min(maxBatchSize, maxQueueSize)` items are pending, or when the
 * oldest pending items have waited `flushIntervalMs`. Memory is bounded by `maxQueueSize` pending
 * items, the items of the one request in flight, and at most one body that zlib still holds after
 * its batch failed. Counters only ever grow, by integers. The flush timer is `unref()`ed and armed
 * only while items are pending, so an idle queue holds none.
 */
export function createOtlpBatchQueue<T>(options: OtlpBatchQueueOptions<T>): OtlpBatchQueue<T> {
  const {
    maxQueueSize,
    flushIntervalMs,
    encode,
    target,
    closeTimeoutMs,
    retries,
    backoffMs,
    onError,
  } = options;
  const batchSize = Math.min(options.maxBatchSize, maxQueueSize);

  const pending = createBoundedQueue<PendingEntry<T>>(maxQueueSize);
  let closed = false;
  let droppedBatches = 0;
  let failedBatches = 0;
  let droppedItems = 0;
  let exportedItems = 0;
  let partialBatches = 0;
  let rejectedItems = 0;
  let failedItems = 0;
  /** The running drain loop, if any. At most one, so at most one request is ever open. */
  let drain: Promise<void> | undefined;
  /** True while a request is in flight. */
  let sending = false;
  /** How many of the oldest pending items must be sent now, whatever the batch size. */
  let due = 0;
  let timer: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  let settledWaiters: (() => void)[] = [];
  /** Aborted when `close()` gives up waiting: cancels the request in flight. */
  const abortOnClose = new AbortController();
  const gzipBody = createBodyCompressor(target, abortOnClose.signal);
  /** Aborted when `close()` starts: a batch waiting for its retry stops waiting. */
  const stopRetries = new AbortController();

  function report(error: Error): void {
    if (onError !== undefined) {
      try {
        onError(error);
        return;
      } catch {
        // The callback threw; fall through to the warning so the failure is never silent.
      }
    }
    process.emitWarning(error);
  }

  /** Drops not yet reported: the first is reported at once, later ones once per interval. */
  let unreportedDrops = 0;
  let lastDropReportAt = Number.NEGATIVE_INFINITY;
  let dropReportTimer: NodeJS.Timeout | undefined;

  /** Reports the unreported drops as one error now, and cancels the pending drop report. */
  function reportDropsNow(): void {
    if (dropReportTimer !== undefined) {
      clearTimeout(dropReportTimer);
      dropReportTimer = undefined;
    }
    if (unreportedDrops === 0) return;
    const count = unreportedDrops;
    unreportedDrops = 0;
    lastDropReportAt = performance.now();
    report(
      new Error(
        `OTLP export to ${target.origin}: dropped ${String(count)} item(s); the export queue was full or the exporter was closed`,
      ),
    );
  }

  /**
   * Records `count` dropped items. A burst of drops yields a handful of aggregated reports, never
   * one per item and never none; the only timer is `unref()`ed.
   */
  function reportDrops(count: number): void {
    if (count <= 0) return;
    unreportedDrops += count;
    if (dropReportTimer !== undefined) return;
    const remaining = DROP_REPORT_INTERVAL_MS - (performance.now() - lastDropReportAt);
    if (remaining <= 0) {
      reportDropsNow();
      return;
    }
    dropReportTimer = setTimeout(reportDropsNow, Math.ceil(remaining));
    dropReportTimer.unref();
  }

  function countDropped(entries: readonly PendingEntry<T>[]): void {
    droppedItems += entries.length;
    for (const { call } of entries) {
      if (!call.dropped) {
        call.dropped = true;
        droppedBatches += 1;
      }
    }
  }

  function failRequest(count: number, error: Error): void {
    failedBatches += 1;
    failedItems += count;
    report(error);
  }

  function clearTimer(): void {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  }

  /** Whether the pending items at the last `flush()`/timer fire are sent and nothing is in flight. */
  function isSettled(): boolean {
    return !sending && (pending.size === 0 || due === 0);
  }

  function notifySettled(): void {
    if (!isSettled()) return;
    const waiters = settledWaiters;
    settledWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function whenSettled(): Promise<void> {
    if (isSettled()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      settledWaiters.push(resolve);
    });
  }

  function isDue(): boolean {
    return pending.size > 0 && (pending.size >= batchSize || due > 0);
  }

  function armTimer(): void {
    if (timer !== undefined || closed || pending.size === 0) return;
    timer = setTimeout(onTimer, Math.min(flushIntervalMs, MAX_TIMER_DELAY_MS));
    timer.unref();
  }

  function onTimer(): void {
    timer = undefined;
    due = pending.size;
    startDrain();
  }

  /** Waits `ms`, or less if `close()` starts meanwhile. Never rejects. */
  function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(waitTimer);
        stopRetries.signal.removeEventListener('abort', done);
        resolve();
      };
      const waitTimer = setTimeout(done, ms);
      waitTimer.unref();
      stopRetries.signal.addEventListener('abort', done, { once: true });
    });
  }

  function failBatch(count: number, error: Error, note: string): void {
    failRequest(count, note === '' ? error : new Error(`${error.message} (${note})`, error));
  }

  /**
   * Sends one batch, again after a retryable failure up to `retries` times. The wait doubles from
   * `backoffMs` with jitter; the server's `Retry-After` replaces it, and one longer than
   * `timeoutMs` fails the batch at once. A failure is counted and reported once, after the last
   * attempt. A batch that cannot be encoded or compressed throws here; the drain loop counts it as
   * one failure.
   */
  async function sendBatch(entries: readonly PendingEntry<T>[]): Promise<void> {
    const json = encode(entries.map((entry) => entry.item));
    // Once per batch: every attempt sends the same bytes.
    const body = target.compression === 'gzip' ? await gzipBody(json) : json;
    for (let attempt = 0; ; attempt += 1) {
      const result = await postOtlpJson(target, body, abortOnClose.signal);
      if (result.ok) {
        if (result.rejected === undefined) {
          exportedItems += entries.length;
          return;
        }
        partialBatches += 1;
        rejectedItems += result.rejected;
        report(
          new Error(
            `OTLP export to ${target.origin}: the endpoint accepted a batch of ${String(entries.length)} item(s) with a partial success and rejected ${String(result.rejected)} span(s), data point(s) or log record(s)`,
          ),
        );
        return;
      }
      const attempts = attempt + 1 > 1 ? `after ${String(attempt + 1)} attempts` : '';
      if (!result.retry || attempt >= retries) {
        failBatch(entries.length, result.error, attempts);
        return;
      }
      if (closed) {
        failBatch(entries.length, result.error, 'retries stopped, exporter closed');
        return;
      }
      if (result.retryAfterMs !== undefined && result.retryAfterMs > target.timeoutMs) {
        failBatch(
          entries.length,
          result.error,
          'the server asked for a wait longer than timeoutMs',
        );
        return;
      }
      await wait(result.retryAfterMs ?? backoffMs * 2 ** attempt * (0.5 + Math.random() / 2));
      if (closed) {
        failBatch(entries.length, result.error, 'retries stopped, exporter closed');
        return;
      }
    }
  }

  /**
   * Sends coalesced requests one after another while there is due work. Every path is inside
   * `try`/`catch`/`finally`, so the promise never rejects.
   */
  async function drainLoop(): Promise<void> {
    try {
      while (isDue()) {
        const entries = pending.take(batchSize);
        due = Math.max(0, due - entries.length);
        if (pending.size === 0) clearTimer();
        sending = true;
        try {
          await sendBatch(entries);
        } catch (cause) {
          failRequest(entries.length, toError(cause));
        } finally {
          sending = false;
          notifySettled();
        }
      }
    } finally {
      drain = undefined;
      armTimer();
      notifySettled();
    }
  }

  /** Starts the drain loop when there is due work and none is running. */
  function startDrain(): void {
    // `isDue()` guarantees the loop's first iteration awaits, so `drain` is set before it can end.
    if (drain === undefined && isDue()) drain = drainLoop();
  }

  function push(batch: readonly T[]): void {
    const items = [...batch];
    if (items.length === 0) return;
    const call = { dropped: false };
    if (closed) {
      droppedItems += items.length;
      droppedBatches += 1;
      reportDrops(items.length);
      return;
    }
    let evictedCount = 0;
    for (const item of items) {
      const evicted = pending.push({ item, call });
      if (evicted === undefined) continue;
      countDropped([evicted]);
      due = Math.max(0, due - 1);
      evictedCount += 1;
    }
    reportDrops(evictedCount);
    startDrain();
    armTimer();
  }

  async function flush(): Promise<void> {
    due = pending.size;
    startDrain();
    await whenSettled();
    reportDropsNow();
  }

  function dropPending(): void {
    const entries = pending.take(pending.size);
    due = 0;
    if (entries.length === 0) return;
    countDropped(entries);
    report(
      new Error(
        `OTLP export to ${target.origin}: close() timed out after ${String(closeTimeoutMs)}ms; dropped ${String(entries.length)} item(s)`,
      ),
    );
  }

  async function shutdown(): Promise<void> {
    closed = true;
    stopRetries.abort();
    clearTimer();
    due = pending.size;
    startDrain();
    if (!isSettled()) {
      let deadlineTimer: NodeJS.Timeout | undefined;
      const deadline = new Promise<boolean>((resolve) => {
        deadlineTimer = setTimeout(() => resolve(false), closeTimeoutMs);
      });
      const settled = await Promise.race([whenSettled().then(() => true), deadline]);
      clearTimeout(deadlineTimer);
      if (!settled) {
        // Empty the queue before aborting, so the drain loop has nothing left to send.
        dropPending();
        abortOnClose.abort();
        if (drain !== undefined) await drain;
      }
    }
    reportDropsNow();
  }

  function close(): Promise<void> {
    closing ??= shutdown();
    return closing;
  }

  return {
    push,
    flush,
    close,
    get droppedBatches() {
      return droppedBatches;
    },
    get failedBatches() {
      return failedBatches;
    },
    get droppedItems() {
      return droppedItems;
    },
    get exportedItems() {
      return exportedItems;
    },
    get partialBatches() {
      return partialBatches;
    },
    get rejectedItems() {
      return rejectedItems;
    },
    get failedItems() {
      return failedItems;
    },
  };
}
