import { Transform } from 'node:stream';
import { isCommit } from '../agent/commit.js';
import {
  HEADER_RECORD_TYPE,
  isSpanRecord,
  type HeaderRecord,
  type SpanRecord,
} from '../agent/span-record.js';
import { isErrorRecord } from '../agent/error-record.js';
import { DeoptLine } from './deopts.js';
import { parseErrorRecord } from './error-record.js';

/**
 * Why a record was skipped: not agent data at all, agent-shaped but unusable, or a record from a
 * process other than the one this `consume()` run follows (the first `pid` it saw on any line).
 */
export type IgnoredReason = 'foreign' | 'malformed' | 'other-process';

/** Called once for every skipped record, after the collector's `ignored` counter is incremented. */
export type IgnoredRecordHandler = (record: unknown, reason: IgnoredReason) => void;

/** The keys the agent always writes on a sample line and `addSample` reads. */
const SAMPLE_KEYS = ['timestamp', 'eventLoop', 'memory', 'gc', 'backpressure'] as const;

/** Distinct other pids counted for a run's warning; from this many on it says "or more". */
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
 * count that is not a non-negative safe integer, or an optional field (`pid` included) of the
 * wrong type.
 */
export function parseSpanRecord(value: unknown): SpanRecord | undefined {
  if (!isPlainObject(value) || !isSpanRecord(value)) {
    return undefined;
  }
  const { pid, traceId, spanId, name, method, path, parentSpanId, aborted, route } =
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
    `phargus collector: skipped samples and spans from ${count} on this stream; windows follow pid ` +
      `${String(followed)} only (counted in collector.ignored as other-process; see docs/LIMITS.md)`,
    'PhargusCollectorWarning',
  );
}

/**
 * Object-mode Transform that forwards sample records unchanged and each well-formed error line as
 * the fresh object `parseErrorRecord` builds, forwards each `DeoptLine` the decoder built, hands
 * each well-formed span to `onSpan` as the fresh object `parseSpanRecord` builds and each
 * well-formed header to `onHeader`, shows each kept sample to `onSample` before forwarding it, and
 * hands every other record to `onSkip`. A throw from any of them errors the Transform, so the
 * pipeline rejects. A span with a route template is then forwarded too, in stream order, so that it
 * is tallied in the right window; other spans and headers are not.
 *
 * One guard serves one `consume()` run and follows one process: the first `pid` it sees on a
 * sample, span, error or header. Any of them with another `pid` is skipped as `other-process`;
 * samples and spans without a `pid` (an older agent) pass. When the guard is destroyed
 * (its run ended, failed or was aborted) it emits one process warning saying how many other
 * processes it skipped, if any.
 */
export function createRecordGuard(
  onSkip: (record: unknown, reason: IgnoredReason) => void,
  onSpan: (span: SpanRecord) => void,
  onHeader: (header: HeaderRecord) => void = () => {},
  onSample: (sample: Record<string, unknown>) => void = () => {},
): Transform {
  let followed: number | undefined;
  const others = new Set<number>();
  return new Transform({
    objectMode: true,
    transform(chunk: unknown, _encoding, callback): void {
      if (chunk instanceof DeoptLine) {
        callback(null, chunk);
        return;
      }
      const span = parseSpanRecord(chunk);
      const header = span === undefined ? parseHeaderRecord(chunk) : undefined;
      const error =
        span === undefined && header === undefined ? parseErrorRecord(chunk) : undefined;
      let kind: ReturnType<typeof classifyRecord> | 'other-process' =
        span !== undefined
          ? 'span'
          : header !== undefined
            ? 'header'
            : error !== undefined
              ? 'error'
              : classifyRecord(chunk);
      if (kind !== 'foreign' && kind !== 'malformed') {
        const pid =
          span?.pid ?? header?.pid ?? error?.pid ?? samplePid(chunk as Record<string, unknown>);
        followed ??= pid;
        if (pid !== undefined && pid !== followed) {
          kind = 'other-process';
          if (others.size < MAX_COUNTED_OTHER_PIDS) {
            others.add(pid);
          }
        }
      }
      if (kind === 'error') {
        callback(null, error);
        return;
      }
      try {
        if (kind === 'sample') {
          onSample(chunk as Record<string, unknown>);
        } else if (kind === 'span') {
          onSpan(span as SpanRecord);
        } else if (kind === 'header') {
          onHeader(header as HeaderRecord);
        } else {
          onSkip(chunk, kind);
        }
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (kind === 'sample') {
        callback(null, chunk);
        return;
      }
      // A span of another process has a route too, but `kind` is then `other-process`.
      if (kind === 'span' && span?.route !== undefined) {
        callback(null, span);
        return;
      }
      callback();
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
