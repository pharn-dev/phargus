import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { excludeFromBackpressure } from './backpressure-probe.js';
import { createBoundedQueue } from './bounded-queue.js';

export type NdjsonExporterOptions = {
  /**
   * Maximum queued lines in each lane (`export()` records and `exportSpan()` lines) before that
   * lane drops its oldest. Defaults to 1024.
   */
  queueBound?: number;
  /**
   * Leave the destination open when the exporter stops, and take off the `error` listeners the
   * exporter and its `pipeline()` call added once the pipeline has settled. For a destination the
   * app shares with the agent, like `process.stdout`. Defaults to false: `stop()` ends the destination.
   */
  shared?: boolean;
};

export type NdjsonExporter = {
  /** Encode one record and queue it for the destination. Spans never evict it. */
  export(record: unknown): void;
  /**
   * Encode one span record and queue it in the span lane. The span lane has its own bound and is
   * written only while no `export()` record is waiting, so a burst of spans never displaces a sample.
   */
  exportSpan(record: unknown): void;
  /**
   * Encode one record and hold it for the first line written from either lane: the two go out as
   * one chunk. It takes no queue slot and is never counted; with no line after it, it is not written.
   */
  hold(record: unknown): void;
  /** Integer count of `export()` records discarded without reaching the destination. */
  readonly droppedRecords: number;
  /** Integer count of `exportSpan()` records discarded without reaching the destination. */
  readonly droppedSpans: number;
  /** Flush both lanes, end the destination, and return `done`. */
  stop(): Promise<void>;
  /** The pipeline() result: resolves on a clean stop, rejects with the destination's error. */
  readonly done: Promise<void>;
};

const DEFAULT_QUEUE_BOUND = 1024;

/**
 * Encode one record as a single NDJSON line (JSON text plus a trailing newline).
 * Encode failures (a cycle, a BigInt) propagate as the TypeError JSON.stringify throws.
 */
export function encodeNdjsonLine(record: unknown): string {
  const text = JSON.stringify(record) as string | undefined;
  if (text === undefined) {
    throw new TypeError('record is not JSON-serializable (undefined, function or symbol)');
  }
  return `${text}\n`;
}

export function createNdjsonExporter(
  destination: Writable,
  options: NdjsonExporterOptions = {},
): NdjsonExporter {
  excludeFromBackpressure(destination);
  const queueBound = options.queueBound ?? DEFAULT_QUEUE_BOUND;
  // createBoundedQueue validates the bound and throws RangeError.
  const records = createBoundedQueue<string>(queueBound);
  const spans = createBoundedQueue<string>(queueBound);
  let droppedRecords = 0;
  let droppedSpans = 0;
  let stopping = false;
  let closed = false;
  let wake: (() => void) | undefined;
  /** The line `hold()` encoded, until it is written; empty before and after. */
  let held = '';

  const wakeSource = (): void => {
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };

  async function* source(): AsyncGenerator<string, void, undefined> {
    for (;;) {
      // Records first: a span line is written only when no sample is waiting.
      const line = records.shift() ?? spans.shift();
      if (line !== undefined) {
        const chunk = held + line;
        held = '';
        yield chunk;
        continue;
      }
      if (stopping || closed) {
        return;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }

  // A shared destination (`process.stdout`) is not the agent's to end, and `pipeline()` leaves `error` listeners on it
  // after it settles. Keep it open, and take those listeners off once the pipeline has settled,
  // so an app's own stdout error ends the process as it does without the agent.
  const shared = options.shared ?? false;
  const before = new Set<unknown>(destination.listeners('error'));
  const done = shared
    ? pipeline(source(), destination, { end: false })
    : pipeline(source(), destination);
  const added: ((err: Error) => void)[] = [];
  if (shared) {
    for (const listener of destination.listeners('error')) {
      if (!before.has(listener)) added.push(listener);
    }
    // pipeline() does not settle while the source is idle: a destination error wakes it.
    const onDestinationError = (): void => {
      closed = true;
      wakeSource();
    };
    destination.once('error', onDestinationError);
    added.push(onDestinationError);
  }

  const onClosed = (): void => {
    for (const listener of added) destination.removeListener('error', listener);
    closed = true;
    while (records.shift() !== undefined) {
      droppedRecords += 1;
    }
    while (spans.shift() !== undefined) {
      droppedSpans += 1;
    }
    wakeSource();
  };
  // Observes settlement only; the rejection still reaches every caller of `done`.
  done.then(onClosed, onClosed);

  return {
    export(record: unknown): void {
      if (closed || stopping) {
        droppedRecords += 1;
        return;
      }
      const line = encodeNdjsonLine(record);
      if (records.push(line) !== undefined) {
        droppedRecords += 1;
      }
      wakeSource();
    },
    exportSpan(record: unknown): void {
      if (closed || stopping) {
        droppedSpans += 1;
        return;
      }
      const line = encodeNdjsonLine(record);
      if (spans.push(line) !== undefined) {
        droppedSpans += 1;
      }
      wakeSource();
    },
    hold(record: unknown): void {
      held = encodeNdjsonLine(record);
    },
    get droppedRecords(): number {
      return droppedRecords;
    },
    get droppedSpans(): number {
      return droppedSpans;
    },
    stop(): Promise<void> {
      stopping = true;
      wakeSource();
      return done;
    },
    done,
  };
}
