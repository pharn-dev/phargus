import type { CollectorListener } from '../collector/index.js';
import {
  createOtlpMetricsExporter,
  createOtlpTraceExporter,
  type OtlpExporterOptions,
} from '../otel/index.js';
import { isPharnHost } from '../shared/pharn-host.js';
import { pharnKeySeen } from '../shared/pharn-key.js';
import type { OtlpDestination } from './otlp-options.js';
import type { LineWriter } from './report.js';

/** Same as the pharn.dev link's, which closes next to it; well under SHUTDOWN_TIMEOUT_MS. */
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
    // Named here although the key forces it too: what leaves must not depend on one check.
    ...(destination.kind === 'observatory' ? { profile: 'metadata' } : {}),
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

/** The start line that says where OTLP goes and whether it holds request data. */
export function otlpLine({ kind, origin, source }: OtlpDestination): string {
  const to = `sending OTLP metrics and traces to ${origin} (${source})`;
  if (kind === 'observatory') {
    return `${to}: metadata only, no request paths, host name or pid`;
  }
  // What forces the exporters' metadata profile: a key, asked again for each batch, or the host.
  if (pharnKeySeen()) return `${to}: metadata only, because a pharn.dev key is set`;
  if (isPharnHost(new URL(origin).hostname)) {
    return `${to}: metadata only, because the endpoint is on pharn.dev`;
  }
  return `${to}, with request paths, the host name and the pid`;
}

/** The start line that names the variables the observatory opt-in leaves unused, if any. */
export function otlpWarning({ overridden, source }: OtlpDestination): string | undefined {
  if (overridden.length === 0) return undefined;
  const ignored = `${overridden.join(' and ')} ${overridden.length === 1 ? 'is' : 'are'} ignored`;
  return `warning: ${source} is on and OTLP goes to one destination: ${ignored}`;
}
