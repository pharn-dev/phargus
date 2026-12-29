import { Transform } from 'node:stream';
import { isCommit } from '../agent/commit.js';
import {
  HEADER_RECORD_TYPE,
  isSpanRecord,
  type HeaderRecord,
  type SpanRecord,
} from '../agent/span-record.js';
import { isErrorRecord, type ErrorRecord } from '../agent/error-record.js';
import { DeoptLine } from './deopts.js';
import { parseErrorRecord } from './error-record.js';

/**
 * Why a record was skipped: not agent data at all, agent-shaped but unusable, or a sample or span
 * from a process other than the one this `consume()` run follows (the first `pid` it saw on any
 * line). Errors and headers of another process are used, not skipped, and so are the request counts
 * on its samples and spans.
 */
export type IgnoredReason = 'foreign' | 'malformed' | 'other-process';

/** Called once for every skipped record, after the collector's `ignored` counter is incremented. */
export type IgnoredRecordHandler = (record: unknown, reason: IgnoredReason) => void;

/** The keys the agent always writes on a sample line and `addSample` reads. */
const SAMPLE_KEYS = ['timestamp', 'eventLoop', 'memory', 'gc', 'backpressure'] as const;

/**
 * Most other processes one run keeps apart: the pids counted for its warning, which from this many on
 * says "or more", and the processes whose commit and request count `createRunProcesses` remembers.
 */
export const MAX_COUNTED_OTHER_PIDS = 1024;

/** How far ahead of the collector's clock a sample's timestamp may be: 24 hours, in ms. */
export const MAX_SAMPLE_FUTURE_MS = 24 * 60 * 60 * 1000;

/** Every numeric field the window aggregator reads, as [group, field]. */
const NUMERIC_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['eventLoop', 'max'],
  ['eventLoop', 'p99'],
  ['eventLoop', 'mean'],
  ['memory', 'heapUsed'],
  ['memory', 'rss'],
  ['gc', 'count'],
  ['gc', 'totalPause'],
  ['gc', 'maxPause'],
  ['backpressure', 'events'],
  ['backpressure', 'totalStall'],
  ['backpressure', 'maxStall'],
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidSample(record: Record<string, unknown>, now: number): boolean {
  const { timestamp } = record;
  // A future-dated line would open a window no real sample can close.
  if (!Number.isSafeInteger(timestamp) || (timestamp as number) > now + MAX_SAMPLE_FUTURE_MS) {
    return false;
  }
  for (const [group, field] of NUMERIC_FIELDS) {
    const section = record[group];
    if (!isPlainObject(section) || typeof section[field] !== 'number') {
      return false;
    }
  }
  return true;
}

/** Longest string a stored span keeps, in UTF-16 code units; longer strings are cut. */
export const MAX_SPAN_STRING_LENGTH = 1024;

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;

/** `value` when it is a non-negative safe integer, else undefined. */
export function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * `text` cut to MAX_SPAN_STRING_LENGTH. A cut is copied through a Buffer: V8 may keep a plain
 * `slice` as a view of the whole parsed string, which would retain the long line.
 */
function cut(text: string): string {
  if (text.length <= MAX_SPAN_STRING_LENGTH) {
    return text;
  }
  return Buffer.from(text.slice(0, MAX_SPAN_STRING_LENGTH), 'utf16le').toString('utf16le');
}

/**
 * Rebuild a span line as a fresh object holding only the agent's span fields, strings cut to
 * MAX_SPAN_STRING_LENGTH. Returns undefined when any field is missing or has the wrong type:
 * ids that are not lowercase hex of the agent's length, a non-string name, method or path, a
 * count that is not a non-negative safe integer, a `kind` other than `client`, or an optional field
 * (`pid` included) of the wrong type.
 */
export function parseSpanRecord(value: unknown): SpanRecord | undefined {
  if (!isPlainObject(value) || !isSpanRecord(value)) {
    return undefined;
  }
  const { pid, traceId, spanId, name, method, path, parentSpanId, aborted, route, kind, host } =
    value as Record<string, unknown>;
  const statusCode = nonNegativeInt(value.statusCode);
  const startTimeMs = nonNegativeInt(value.startTimeMs);
  const durationNs = nonNegativeInt(value.durationNs);
  if (
    typeof traceId !== 'string' ||
    !TRACE_ID_PATTERN.test(traceId) ||
    typeof spanId !== 'string' ||
    !SPAN_ID_PATTERN.test(spanId) ||
    typeof name !== 'string' ||
    typeof method !== 'string' ||
    typeof path !== 'string' ||
    statusCode === undefined ||
    startTimeMs === undefined ||
    durationNs === undefined ||
    (parentSpanId !== undefined &&
      (typeof parentSpanId !== 'string' || !SPAN_ID_PATTERN.test(parentSpanId))) ||
    (aborted !== undefined && typeof aborted !== 'boolean') ||
    (route !== undefined && typeof route !== 'string') ||
    (kind !== undefined && kind !== 'client') ||
    (host !== undefined && typeof host !== 'string') ||
    (pid !== undefined && !Number.isSafeInteger(pid))
  ) {
    return undefined;
  }
  const span: SpanRecord = {
    type: 'span',
    traceId,
    spanId,
    name: cut(name),
    method: cut(method),
    path: cut(path),
    statusCode,
    startTimeMs,
    durationNs,
  };
  if (pid !== undefined) {
    span.pid = pid as number;
  }
  if (parentSpanId !== undefined) {
    span.parentSpanId = parentSpanId;
  }
  // The agent writes `aborted` only as `true`; `false` means the same as leaving it out.
  if (aborted === true) {
    span.aborted = true;
  }
  if (route !== undefined) {
    span.route = cut(route);
  }
  if (kind !== undefined) {
    span.kind = kind;
  }
  if (host !== undefined) {
    span.host = cut(host);
  }
  return span;
}

/** A `nodeVersion` the collector keeps: major.minor.patch, without a leading `v`. */
const NODE_VERSION_PATTERN = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;

/**
 * Rebuild a header line as a fresh object holding only the agent's header fields, the commit in
 * lowercase. A `nodeVersion` that is not major.minor.patch (a nightly build's) is left out, so it
 * never costs the commit beside it. Returns undefined unless `type` is `"header"`, `pid` is a safe
 * integer, and the optional `commit` (7 to 40 hexadecimal characters) and `commitIgnored` (a
 * non-negative safe integer) are well-formed.
 */
export function parseHeaderRecord(value: unknown): HeaderRecord | undefined {
  if (!isPlainObject(value) || value['type'] !== HEADER_RECORD_TYPE) {
    return undefined;
  }
  const { pid, commit, nodeVersion } = value;
  const commitIgnored = nonNegativeInt(value['commitIgnored']);
  if (
    !Number.isSafeInteger(pid) ||
    (commit !== undefined && !isCommit(commit)) ||
    (value['commitIgnored'] !== undefined && commitIgnored === undefined)
  ) {
    return undefined;
  }
  const header: HeaderRecord = { type: HEADER_RECORD_TYPE, pid: pid as number };
  if (typeof nodeVersion === 'string' && NODE_VERSION_PATTERN.test(nodeVersion)) {
    header.nodeVersion = nodeVersion;
  }
  if (commit !== undefined) {
    header.commit = commit.toLowerCase();
  }
  if (commitIgnored !== undefined) {
    header.commitIgnored = commitIgnored;
  }
  return header;
}

/**
 * Deterministic key-membership classification of one parsed record.
 * `span`, `header`, `error` and `sample` are used; `foreign` and `malformed` are skipped. A record with
 * `type: "header"` is a `header` only when `parseHeaderRecord` accepts it, else `malformed`. A sample whose
 * `timestamp` is not a safe integer, or is more than 24 hours ahead of `now`, is `malformed`. A
 * record with `type: "span"` is a `span` only when `parseSpanRecord` accepts it, and one with
 * `type: "error"` an `error` only when `parseErrorRecord` does; else each is `malformed`.
 */
export function classifyRecord(
  value: unknown,
  now: number = Date.now(),
): 'sample' | 'span' | 'header' | 'error' | 'foreign' | 'malformed' {
  if (isSpanRecord(value)) {
    return parseSpanRecord(value) === undefined ? 'malformed' : 'span';
  }
  if (isErrorRecord(value)) {
    return parseErrorRecord(value, now) === undefined ? 'malformed' : 'error';
  }
  if (isPlainObject(value) && value['type'] === HEADER_RECORD_TYPE) {
    return parseHeaderRecord(value) === undefined ? 'malformed' : 'header';
  }
  if (!isPlainObject(value) || value['type'] !== undefined) {
    return 'foreign';
  }
  for (const key of SAMPLE_KEYS) {
    if (!(key in value)) {
      return 'foreign';
    }
  }
  return isValidSample(value, now) ? 'sample' : 'malformed';
}

/** A sample's or error's writer: its integer `pid`, or `undefined` for an older agent that wrote none. */
function samplePid(sample: Record<string, unknown>): number | undefined {
  const { pid } = sample;
  return Number.isSafeInteger(pid) ? (pid as number) : undefined;
}

/** The one process warning of a run that skipped records from `others` other processes. */
function warnOtherProcesses(followed: number | undefined, others: number): void {
  const count =
    others >= MAX_COUNTED_OTHER_PIDS
      ? `${String(MAX_COUNTED_OTHER_PIDS)} or more other processes`
      : `${String(others)} other process${others === 1 ? '' : 'es'}`;
  process.emitWarning(
    `pharn-node-diagnostics collector: skipped samples and spans from ${count} on this stream; windows follow pid ` +
      `${String(followed)} only (counted in collector.ignored as other-process; see docs/LIMITS.md)`,
    'PharnNodeDiagnosticsCollectorWarning',
  );
}

/**
 * What a guard does with each record. `other` is the writer's `pid` when it is not the process the
 * run follows, else undefined.
 */
export type RecordGuardHandlers = {
  skip(record: unknown, reason: IgnoredReason): void;
  header(header: HeaderRecord, other: number | undefined): void;
  sample(sample: Record<string, unknown>, other: number | undefined): void;
  span(span: SpanRecord, other: number | undefined): void;
  /** Returns the error to forward: with the commit of the process that wrote it. */
  error(error: ErrorRecord, other: number | undefined): ErrorRecord;
};

/**
 * Object-mode Transform that hands each record to its handler: a well-formed span, header or error as
 * the fresh object its parser builds, a sample as it came, anything else to `skip`. It forwards the
 * followed process's samples, every error `handlers.error` returns, and each `DeoptLine` the decoder
 * built. A span with a route template is forwarded too, in stream order, so that it is tallied in the
 * right window; other spans and headers are not. A throw from a handler errors the Transform, so the
 * pipeline rejects.
 *
 * One guard serves one `consume()` run and follows one process: the first `pid` it sees on a
 * sample, span, error or header. Errors and headers of another process are used like its own. A
 * sample or span of another process goes to its handler and is then skipped as `other-process`;
 * samples and spans without a `pid` (an older agent) pass. When the guard is destroyed (its run
 * ended, failed or was aborted) it emits one process warning saying how many other processes it
 * skipped samples or spans from, if any.
 */
export function createRecordGuard(handlers: RecordGuardHandlers): Transform {
  let followed: number | undefined;
  const others = new Set<number>();

  /** Hands one record to its handlers; returns what goes on to the windows, if anything. */
  const handle = (chunk: unknown): unknown => {
    const span = parseSpanRecord(chunk);
    const header = span === undefined ? parseHeaderRecord(chunk) : undefined;
    const error = span === undefined && header === undefined ? parseErrorRecord(chunk) : undefined;
    if (span === undefined && header === undefined && error === undefined) {
      const kind = classifyRecord(chunk);
      if (kind !== 'sample') {
        handlers.skip(chunk, kind === 'foreign' ? 'foreign' : 'malformed');
        return undefined;
      }
    }
    // Not one of the three parsed above: a sample.
    const sample = chunk as Record<string, unknown>;
    const pid = span?.pid ?? header?.pid ?? error?.pid ?? samplePid(sample);
    followed ??= pid;
    const other = pid === followed ? undefined : pid;
    if (error !== undefined) {
      return handlers.error(error, other);
    }
    if (header !== undefined) {
      handlers.header(header, other);
      return undefined;
    }
    if (span !== undefined) {
      handlers.span(span, other);
    } else {
      handlers.sample(sample, other);
    }
    if (other !== undefined) {
      if (others.size < MAX_COUNTED_OTHER_PIDS) {
        others.add(other);
      }
      handlers.skip(chunk, 'other-process');
      return undefined;
    }
    if (span !== undefined) {
      return span.route === undefined ? undefined : span;
    }
    return sample;
  };

  return new Transform({
    objectMode: true,
    transform(chunk: unknown, _encoding, callback): void {
      let forwarded: unknown;
      try {
        forwarded = chunk instanceof DeoptLine ? chunk : handle(chunk);
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      callback(null, forwarded);
    },
    destroy(error, callback): void {
      if (others.size > 0) {
        warnOtherProcesses(followed, others.size);
        others.clear();
      }
      callback(error);
    },
  });
}
