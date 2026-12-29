import type { CollectorListener } from '../collector/index.js';
import {
  createOtlpMetricsExporter,
  createOtlpTraceExporter,
  type OtlpExporterOptions,
} from '../otel/index.js';
import type { OtlpDestination } from './otlp-options.js';
import type { LineWriter } from './report.js';

/** How long the last sends may take on shutdown; well under SHUTDOWN_TIMEOUT_MS. */
const CLOSE_TIMEOUT_MS = 2000;

export type OpenedOtlp = {
  /** For `collector.subscribe`: windows go out as metrics, spans as traces. */
  readonly listeners: readonly CollectorListener[];
  /** Windows and spans in batches the endpoint accepted whole. */
  readonly sent: number;
  /**
   * Windows and spans dropped from a queue or in a failed request, plus the spans or data points the
   * endpoint rejected in a batch it accepted in part (one window holds many data points).
   */
  readonly dropped: number;
  /** Sends what is pending for at most CLOSE_TIMEOUT_MS, then drops and counts it. */
  close(): Promise<void>;
};

/**
 * An `onError` that writes the first failure of a streak only, or a wrong endpoint would print a
 * line every second. A streak ends when `exported` has grown; `otlp.dropped` counts every loss.
 */
function firstOfStreak(write: LineWriter, exported: () => number): (error: Error) => void {
  let exportedAtReport: number | undefined;
  return (error) => {
    const now = exported();
    if (now === exportedAtReport) return;
    exportedAtReport = now;
    write(error.message);
  };
}

/**
 * Creates the two OTLP exporters for one destination. Throws when a header cannot be sent; that
 * message can name the header, so the caller decides what to print.
 */
export function openOtlp(destination: OtlpDestination, write: LineWriter): OpenedOtlp {
  const options = {
    headers: { ...destination.headers },
    closeTimeoutMs: CLOSE_TIMEOUT_MS,
  } satisfies Omit<OtlpExporterOptions, 'url'>;
  const metrics = createOtlpMetricsExporter({
    ...options,
    url: destination.metricsUrl,
    onError: firstOfStreak(write, () => metrics.exportedItems),
  });
  const traces = createOtlpTraceExporter({
    ...options,
    url: destination.tracesUrl,
    onError: firstOfStreak(write, () => traces.exportedItems),
  });
  const exporters = [metrics, traces];

  return {
    listeners: exporters.map(({ listener }) => listener),
    get sent() {
      return exporters.reduce((sum, { exportedItems }) => sum + exportedItems, 0);
    },
    get dropped() {
      return exporters.reduce(
        (sum, { droppedItems, failedItems, rejectedItems }) =>
          sum + droppedItems + failedItems + rejectedItems,
        0,
      );
    },
    close: async () => {
      await Promise.all(exporters.map((exporter) => exporter.close()));
    },
  };
}

/** The start line that says where OTLP goes and that it holds request data. */
export function otlpLine({ origin, source }: OtlpDestination): string {
  return `sending OTLP metrics and traces to ${origin} (${source}), with request paths, the host name and the pid`;
}
