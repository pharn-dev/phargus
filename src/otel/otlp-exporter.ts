import type { AggregatedWindow, CollectorListener, SpanRecord } from '../collector/index.js';
import { pharnKeySeen } from '../shared/pharn-key.js';
import { createOtlpBatchQueue } from './otlp-batch-queue.js';
import {
  resolveOtlpExporterOptions,
  type OtlpExporterOptions,
  type ResolvedOtlpExporterOptions,
} from './otlp-exporter-options.js';
import {
  DEFAULT_SERVICE_INSTANCE_ID,
  requireServiceInstanceId,
  toOtlpMetrics,
} from './otlp-metrics.js';
import { toOtlpTraces } from './otlp-traces.js';

/** An OTLP/HTTP JSON exporter of items (collector windows or spans). */
export type OtlpExporter<T> = {
  /**
   * Adds items to the pending queue. Synchronous; never throws, never awaits. Pending items are
   * batched: one request carries up to `maxBatchSize` items and is sent when a full batch is
   * pending or after `flushIntervalMs`. When more than `maxQueueSize` items are pending, the
   * OLDEST are dropped, counted and reported. Call `close()` or `flush()` before the process
   * exits: items still pending at exit are not delivered.
   */
  export(items: T | readonly T[]): void;
  /**
   * Sends the items pending at the call and resolves once they, and the request in flight, are
   * done. Never rejects for an export failure.
   */
  flush(): Promise<void>;
  /**
   * Stops accepting items, then flushes for at most `closeTimeoutMs` (default `timeoutMs`); items
   * still pending then are dropped and reported, the request in flight is aborted. Items exported
   * after `close()` are dropped and counted. Idempotent.
   */
  close(): Promise<void>;
  /** Export calls that lost at least one item, each counted once. */
  readonly droppedBatches: number;
  /** Requests that failed, or whose items could not be encoded or compressed. */
  readonly failedBatches: number;
  /** Items dropped: evicted from a full queue, exported after `close()`, or dropped by `close()`. */
  readonly droppedItems: number;
  /** Items the endpoint accepted whole (a 2xx answer with no `partialSuccess`). */
  readonly exportedItems: number;
  /** Items in a failed request, or in a batch that could not be encoded or compressed. */
  readonly failedItems: number;
  /** Batches accepted with a populated `partialSuccess`; never retried, reported once. */
  readonly partialBatches: number;
  /** Spans or data points rejected in those answers, as the endpoint counted them. */
  readonly rejectedItems: number;
  /** For `collector.subscribe(exporter.listener)`: one item per callback. */
  readonly listener: CollectorListener;
};

export type OtlpMetricsExporterOptions = OtlpExporterOptions & {
  /**
   * The `service.instance.id` resource attribute: a non-empty string. Defaults to a random UUID
   * generated once per process, shared by every metrics exporter in it. The `metadata` profile sends
   * a value that is not a UUID of version 4, 5, 7 or 8 as a UUID made from its SHA-256, since it may
   * hold a host name or a MAC address.
   */
  serviceInstanceId?: string;
};

/** Exports collector windows as OTLP metrics; `listener.window` receives them. */
export type OtlpMetricsExporter = OtlpExporter<AggregatedWindow>;

export type OtlpTraceExporterOptions = OtlpExporterOptions;

/** Exports span records as OTLP traces; `listener.span` receives them. */
export type OtlpTraceExporter = OtlpExporter<SpanRecord>;

/**
 * The one exporter behind both public factories: validates `options`, builds the batch queue with
 * `encode` and exposes it. `listen` maps the export function onto the collector callback.
 */
function createOtlpExporter<T>(
  options: OtlpExporterOptions,
  encode: (
    batch: readonly T[],
    resolved: Pick<ResolvedOtlpExporterOptions, 'serviceName' | 'serviceVersion' | 'profile'>,
  ) => string,
  listen: (exportItems: (item: T) => void) => CollectorListener,
): OtlpExporter<T> {
  const { serviceName, serviceVersion, profile, ...queueOptions } =
    resolveOtlpExporterOptions(options);
  const queue = createOtlpBatchQueue<T>({
    ...queueOptions,
    // Asked again for each batch: a key can reach the process after the exporter was created.
    encode: (batch) =>
      encode(batch, {
        serviceName,
        serviceVersion,
        profile: pharnKeySeen() ? 'metadata' : profile,
      }),
  });

  function exportItems(items: T | readonly T[]): void {
    queue.push(Array.isArray(items) ? (items as readonly T[]) : [items as T]);
  }

  return {
    export: exportItems,
    flush: () => queue.flush(),
    close: () => queue.close(),
    get droppedBatches() {
      return queue.droppedBatches;
    },
    get failedBatches() {
      return queue.failedBatches;
    },
    get droppedItems() {
      return queue.droppedItems;
    },
    get exportedItems() {
      return queue.exportedItems;
    },
    get failedItems() {
      return queue.failedItems;
    },
    get partialBatches() {
      return queue.partialBatches;
    },
    get rejectedItems() {
      return queue.rejectedItems;
    },
    listener: listen(exportItems),
  };
}

export function createOtlpMetricsExporter(
  options: OtlpMetricsExporterOptions,
): OtlpMetricsExporter {
  requireServiceInstanceId(options.serviceInstanceId);
  const serviceInstanceId = options.serviceInstanceId ?? DEFAULT_SERVICE_INSTANCE_ID;
  return createOtlpExporter<AggregatedWindow>(
    options,
    (batch, resolved) => JSON.stringify(toOtlpMetrics(batch, { ...resolved, serviceInstanceId })),
    (exportItems) => ({ window: exportItems }),
  );
}

export function createOtlpTraceExporter(options: OtlpTraceExporterOptions): OtlpTraceExporter {
  return createOtlpExporter<SpanRecord>(
    options,
    (batch, resolved) => JSON.stringify(toOtlpTraces(batch, resolved)),
    (exportItems) => ({ span: exportItems }),
  );
}
