import type { ErrorRecord } from '../agent/error-record.js';
import type { CollectorListener } from '../collector/collector.js';
import { errorSignature } from '../collector/error-signature.js';
import { createOtlpBatchQueue } from '../otel/otlp-batch-queue.js';
import { msToUnixNano } from '../otel/otlp-metrics.js';
import { revisionAttributes } from '../otel/otlp-resource.js';
import type { OtlpKeyValue } from '../otel/otlp-types.js';
import { isSameEndpoint } from '../shared/same-endpoint.js';
import { USER_AGENT } from '../shared/sdk.js';
import { toPayloadGroup } from './payload.js';
import { redactMessage } from './redact-message.js';
import { checkSenderOptions, DEFAULT_PHARN_URL, type PharnSenderOptions } from './sender.js';

// Redacted error messages, apart from the pharn.dev payload, which never carries one (CORE-1136,
// decisions 0001 and 0003). Off unless the caller creates this exporter.

export type PharnContentExporterOptions = PharnSenderOptions & {
  /**
   * The full address the log records are posted to; there is no default. `https:`, or `http:` to a
   * loopback host, without a username or password. Not DEFAULT_PHARN_URL.
   */
  url: string;
  /**
   * Called with the first failure after a success (or after the start), and not again until a
   * request succeeds. The message names the endpoint's origin, never the key or the path.
   * Default: a process warning.
   */
  onError?: (error: Error) => void;
};

export type PharnContentExporter = {
  /** For `collector.subscribe(exporter.listener)`: reads the errors that have a message. */
  readonly listener: CollectorListener;
  /** Scheme, host and port of the endpoint. */
  readonly origin: string;
  /** Messages in requests the endpoint accepted whole. */
  readonly sent: number;
  /**
   * Messages not delivered: of an error the pharn.dev payload cannot carry or of a group past
   * MAX_WINDOW_GROUPS in one window, dropped from the queue, in a failed request, or rejected by the
   * endpoint. A repeat of a group in one window is not one.
   */
  readonly dropped: number;
  /** Sends the messages seen so far. Never rejects. */
  flush(): Promise<void>;
  /** Sends what is left for at most CLOSE_TIMEOUT_MS, drops the rest. */
  close(): Promise<void>;
};

/**
 * The length of a window, one for all groups: the first message of each group in it is sent. Also how
 * long a message waits at most for a full request.
 */
const WINDOW_MS = 10_000;
const MAX_WINDOW_GROUPS = 100;
const MAX_QUEUE = 1000;
const RETRIES = 2;
const BACKOFF_MS = 1000;
const CLOSE_TIMEOUT_MS = 2000;

/** OTLP's severity number for ERROR. */
const SEVERITY_ERROR = 17;

/** One message as sent, with a resource of its own: a request can hold errors of several commits. */
type ContentRecord = {
  resource: { attributes: OtlpKeyValue[] };
  scopeLogs: [
    {
      scope: { name: 'pharn-node-diagnostics' };
      logRecords: [
        {
          timeUnixNano: string;
          severityNumber: typeof SEVERITY_ERROR;
          severityText: 'ERROR';
          attributes: OtlpKeyValue[];
        },
      ];
    },
  ];
};

/**
 * The record for `error`, or undefined when the pharn.dev payload cannot carry it. The signature,
 * class and commit are the ones that payload sends. Nothing else of the error is read.
 */
function toContentRecord(
  error: ErrorRecord,
  message: string,
  key: string,
): ContentRecord | undefined {
  const { timestamp } = error;
  const group = toPayloadGroup({ error, count: 1, firstSeen: timestamp, lastSeen: timestamp });
  if (group === undefined) return undefined;
  const text = (name: string, stringValue: string): OtlpKeyValue => ({
    key: name,
    value: { stringValue },
  });
  return {
    resource: { attributes: revisionAttributes([group], 'metadata') },
    scopeLogs: [
      {
        scope: { name: 'pharn-node-diagnostics' },
        logRecords: [
          {
            timeUnixNano: msToUnixNano(timestamp),
            severityNumber: SEVERITY_ERROR,
            severityText: 'ERROR',
            attributes: [
              text('exception.type', group.class),
              text('exception.message', redactMessage(message, key)),
              text('pharn_node_diagnostics.error.signature', group.signature),
            ],
          },
        ],
      },
    ],
  };
}

/**
 * A collector listener that sends redacted error messages as OTLP/HTTP JSON log records: the first of
 * each group (signature and commit) in each WINDOW_MS window, for at most MAX_WINDOW_GROUPS groups in
 * one. A message is redacted before it is queued, so none waits in memory as it was. The queue is
 * bounded and drops its oldest; `listener.error` is synchronous and never waits on the network. Throws
 * a TypeError or RangeError for a bad option, also for a missing key or address, naming it but never
 * its value.
 */
export function createPharnContentExporter(
  options: PharnContentExporterOptions,
): PharnContentExporter {
  const { key, url, origin, timeoutMs } = checkSenderOptions(options, options.url);
  if (isSameEndpoint(new URL(url), new URL(DEFAULT_PHARN_URL))) {
    throw new TypeError('pharn: url must not be DEFAULT_PHARN_URL, which takes error groups only');
  }
  const { onError } = options;
  let dropped = 0;
  /** The groups seen since `windowStart`. */
  const seen = new Set<string>();
  let windowStart = Number.NEGATIVE_INFINITY;
  /** `queue.exportedItems` at the last report: until it grows, the failure is the same streak. */
  let sentAtReport: number | undefined;

  function report({ message }: Error): void {
    if (sentAtReport === queue.exportedItems) return;
    sentAtReport = queue.exportedItems;
    const error = new Error(`pharn.dev messages: ${message}`);
    if (onError !== undefined) {
      try {
        onError(error);
        return;
      } catch {
        // The callback threw; fall through so the failure is never silent.
      }
    }
    process.emitWarning(error);
  }

  const queue = createOtlpBatchQueue<ContentRecord>({
    maxBatchSize: MAX_WINDOW_GROUPS,
    maxQueueSize: MAX_QUEUE,
    flushIntervalMs: WINDOW_MS,
    encode: (records) => JSON.stringify({ resourceLogs: records }),
    target: {
      url,
      origin,
      headers: { authorization: `Bearer ${key}`, 'user-agent': USER_AGENT },
      timeoutMs,
      compression: 'none',
    },
    closeTimeoutMs: CLOSE_TIMEOUT_MS,
    retries: RETRIES,
    backoffMs: BACKOFF_MS,
    onError: report,
  });

  function record(error: ErrorRecord): void {
    const { message, commit } = error;
    if (message === undefined || message === '') return;
    const now = performance.now();
    if (now - windowStart >= WINDOW_MS) {
      windowStart = now;
      seen.clear();
    }
    const group = `${errorSignature(error).signature} ${commit ?? ''}`;
    if (seen.has(group)) return;
    if (seen.size >= MAX_WINDOW_GROUPS) {
      dropped += 1;
      return;
    }
    seen.add(group);
    const content = toContentRecord(error, message, key);
    if (content === undefined) dropped += 1;
    else queue.push([content]);
  }

  return {
    listener: { error: record },
    origin,
    get sent(): number {
      return queue.exportedItems;
    },
    get dropped(): number {
      return dropped + queue.droppedItems + queue.failedItems + queue.rejectedItems;
    },
    flush: () => queue.flush(),
    close: () => queue.close(),
  };
}
