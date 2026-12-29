import type { AgentSample } from './sampler-controller.js';
import type { TraceSpan } from './span-buffer.js';

/** Discriminator on a span line; sample lines carry no `type`. */
export const SPAN_RECORD_TYPE = 'span';

/**
 * A span line. `pid` is the writer's integer `process.pid`; lines from older agents carry none.
 * The agent never writes `commit` on it: the collector sets it from the process's header line, so
 * a stored span names the commit its process ran.
 */
export type SpanRecord = {
  type: typeof SPAN_RECORD_TYPE;
  pid?: number;
  commit?: string;
} & TraceSpan;

/** Discriminator on the header line. */
export const HEADER_RECORD_TYPE = 'header';

/**
 * The header line: at most one per process, written before its first sample, span or handled error;
 * an uncaught error can come before it. Without `commit` and `commitIgnored`, a process that ends
 * before any of those lines writes none. `nodeVersion` is the process's `process.versions.node`;
 * headers from older agents carry none. `commit` is the commit the process runs (7 to 40 lowercase
 * hexadecimal characters, from `PHARN_NODE_DIAGNOSTICS_COMMIT`, the OpenTelemetry revision or a platform
 * variable); without one, `commitIgnored` counts a value that was set to something else.
 */
export type HeaderRecord = {
  type: typeof HEADER_RECORD_TYPE;
  pid: number;
  nodeVersion?: string;
  commit?: string;
  commitIgnored?: number;
};

/**
 * Cumulative integer counts of records the agent discarded since it started, as carried on every
 * sample line. `samples`: sample lines dropped by the output queue. `spans`: spans dropped by the
 * tracer's buffer or by the output queue's span lane. `errors`: handled errors `captureError` did
 * not write because of its per-second cap; present only once it is above 0.
 */
export type AgentLossCounters = { samples: number; spans: number; errors?: number };

/**
 * A sample line as the auto-started agent writes it: the sample, the writer's integer
 * `process.pid`, `requests` (HTTP requests received since the agent started: a cumulative integer,
 * counted with or without tracing), and its loss accounting. Lines from older agents carry no
 * `pid` or no `requests`.
 */
export type AgentSampleLine = AgentSample & {
  pid: number;
  requests: number;
  dropped: AgentLossCounters;
};

export function isSpanRecord(value: unknown): value is SpanRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === SPAN_RECORD_TYPE
  );
}
