import { createReadStream } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/** @typedef {import('./types.js').Event} Event */
/** @typedef {import('./types.js').LossCounters} LossCounters */
/** @typedef {import('./types.js').Quality} Quality */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Longest recording or project text a helper prints; a longer value is cut and ends with '…'. */
export const TEXT_LIMIT = 200;

/** @param {string} value */
export function shorten(value) {
  return value.length > TEXT_LIMIT ? value.slice(0, TEXT_LIMIT) + '…' : value;
}

/** @param {unknown} value @param {string} key @returns {unknown} */
export function at(value, key) {
  for (const part of key.split('.')) {
    if (!object(value)) return undefined;
    value = value[part];
  }
  return value;
}

/** @param {unknown} value @returns {value is number} */
export function integer(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** @param {unknown} value @returns {value is number} */
export function positiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** @param {unknown} value @param {string[]} paths */
function integers(value, paths) {
  return paths.every((key) => integer(at(value, key)));
}

const COMMIT_PATTERN = /^[0-9a-fA-F]{7,40}$/;
const ERROR_ORIGINS = ['uncaught', 'rejection', 'handled'];

/**
 * Whether `value` is one of `values`, without coercing it: String() on a parsed object such as
 * {"toString":null} throws, which would abort a whole read over one bad line.
 * @param {readonly string[]} values @param {unknown} value
 */
function oneOf(values, value) {
  return typeof value === 'string' && values.includes(value);
}

/** @param {unknown} value */
function optionalCommit(value) {
  return value === undefined || (typeof value === 'string' && COMMIT_PATTERN.test(value));
}

/** @param {unknown} hotspots */
function validHotspots(hotspots) {
  return (
    Array.isArray(hotspots) &&
    hotspots.every(
      (h) => typeof at(h, 'site') === 'string' && integers(h, ['events', 'totalStall', 'maxStall']),
    )
  );
}

/** @param {unknown} dropped */
function validDropped(dropped) {
  return (
    integers(dropped, ['samples', 'spans']) &&
    (at(dropped, 'errors') === undefined || integer(at(dropped, 'errors')))
  );
}

/** @param {unknown} frame */
function validErrorFrame(frame) {
  return (
    object(frame) &&
    typeof frame.file === 'string' &&
    positiveInteger(frame.line) &&
    positiveInteger(frame.column) &&
    (frame.function === undefined || typeof frame.function === 'string') &&
    (frame.inApp === undefined || typeof frame.inApp === 'boolean') &&
    (frame.path === undefined || typeof frame.path === 'string') &&
    (frame.unmapped === undefined || frame.unmapped === true)
  );
}

/** @param {unknown} item */
function validWindowError(item) {
  return (
    object(item) &&
    integer(item.timestamp) &&
    oneOf(ERROR_ORIGINS, item.origin) &&
    typeof item.class === 'string' &&
    typeof item.signature === 'string' &&
    Array.isArray(item.frames) &&
    item.frames.every(validErrorFrame) &&
    (item.code === undefined || typeof item.code === 'string') &&
    (item.message === undefined || typeof item.message === 'string') &&
    (item.traceId === undefined || typeof item.traceId === 'string') &&
    optionalCommit(item.commit) &&
    (item.signatureFlags === undefined ||
      (Array.isArray(item.signatureFlags) &&
        item.signatureFlags.every((flag) => typeof flag === 'string')))
  );
}

/** @param {Record<string, unknown>} data */
function validNewSinceCommit(data) {
  return (
    data.kind === 'new-since-commit' &&
    data.state === 'firing' &&
    ['signature', 'class', 'commit', 'previousCommit'].every(
      (key) => typeof data[key] === 'string',
    ) &&
    integers(data, ['requests', 'windowStart', 'windowEnd']) &&
    oneOf(['persisted', 'since-start'], data.memory)
  );
}

/** A `serve --rules` alert: one edge of a rule, with its new findings. @param {Record<string, unknown>} data */
function validRuleAlert(data) {
  return (
    data.kind === 'rule' &&
    oneOf(['firing', 'resolved'], data.state) &&
    typeof data.ruleId === 'string' &&
    integers(data, ['count', 'windowStart', 'windowEnd']) &&
    Array.isArray(data.findings) &&
    data.findings.every(
      (item) => object(item) && integer(item.windowStart) && typeof item.message === 'string',
    )
  );
}

/** @param {unknown} side */
function validCommitMeasure(side) {
  return (
    object(side) &&
    typeof side.commit === 'string' &&
    typeof side.value === 'number' &&
    Number.isFinite(side.value) &&
    side.value >= 0 &&
    integer(side.windows)
  );
}

/** @param {Record<string, unknown>} data */
function validRegression(data) {
  return (
    data.advisory === true &&
    Array.isArray(data.comparisons) &&
    data.comparisons.every(
      (item) =>
        object(item) &&
        oneOf(['eventLoop.p99', 'heapAfterGc'], item.measure) &&
        oneOf(['regression', 'no-regression', 'not-enough-data'], item.verdict) &&
        validCommitMeasure(item.previous) &&
        validCommitMeasure(item.current),
    )
  );
}

const shared = [
  'eventLoop.max',
  'eventLoop.p99',
  'eventLoop.mean',
  'gc.count',
  'gc.totalPause',
  'gc.maxPause',
  'backpressure.events',
  'backpressure.totalStall',
  'backpressure.maxStall',
];

/** Validate wire data, retaining extra upstream fields. @param {unknown} raw @returns {Event | null} */
export function parseRecord(raw) {
  if (!object(raw)) return null;
  const envelope = typeof raw.event === 'string' && object(raw.data);
  const data = envelope ? raw.data : raw;
  if (!object(data)) return null;
  let kind = envelope
    ? raw.event
    : data.type === 'span'
      ? 'span'
      : data.type === 'header'
        ? 'header'
        : data.type === 'error'
          ? 'error'
          : data.type === undefined && Object.hasOwn(data, 'timestamp')
            ? 'sample'
            : Object.hasOwn(data, 'start')
              ? 'window'
              : Object.hasOwn(data, 'ruleId') || data.kind === 'new-since-commit'
                ? 'alert'
                : '';
  if (kind === 'header') {
    if (
      data.type !== 'header' ||
      !integer(data.pid) ||
      !optionalCommit(data.commit) ||
      (data.commitIgnored !== undefined && !integer(data.commitIgnored))
    )
      return null;
  } else if (kind === 'sample') {
    if (
      !integers(data, [
        'timestamp',
        ...shared,
        'eventLoop.min',
        'eventLoop.p50',
        'memory.heapUsed',
        'memory.heapTotal',
        'memory.rss',
        'memory.external',
        'memory.arrayBuffers',
      ])
    )
      return null;
    if (data.pid !== undefined && !integer(data.pid)) return null;
    if (data.suspendedMs !== undefined && !positiveInteger(data.suspendedMs)) return null;
    if (data.dropped !== undefined && !validDropped(data.dropped)) return null;
    const hotspots = at(data, 'backpressure.hotspots');
    if (hotspots !== undefined && !validHotspots(hotspots)) return null;
  } else if (kind === 'window') {
    if (
      !integers(data, [
        'start',
        'end',
        'count',
        'late',
        ...shared,
        'memory.heapUsedLast',
        'memory.heapUsedMax',
        'memory.rssLast',
        'memory.rssMax',
      ]) ||
      Number(data.end) <= Number(data.start)
    )
      return null;
    const hotspots = at(data, 'backpressure.hotspots');
    if (hotspots !== undefined && !validHotspots(hotspots)) return null;
    if (data.dropped !== undefined && !validDropped(data.dropped)) return null;
    if (!optionalCommit(data.commit)) return null;
    if (
      data.suspended !== undefined &&
      (!object(data.suspended) ||
        !positiveInteger(data.suspended.count) ||
        !positiveInteger(data.suspended.totalMs))
    )
      return null;
    if (
      data.errors !== undefined &&
      (!object(data.errors) ||
        !integer(data.errors.count) ||
        !Array.isArray(data.errors.items) ||
        !data.errors.items.every(validWindowError))
    )
      return null;
  } else if (kind === 'span') {
    if (
      !integers(data, ['startTimeMs', 'durationNs', 'statusCode']) ||
      !['traceId', 'spanId', 'name', 'method', 'path'].every(
        (key) => typeof data[key] === 'string',
      ) ||
      (data.parentSpanId !== undefined && typeof data.parentSpanId !== 'string') ||
      (data.pid !== undefined && !integer(data.pid)) ||
      (data.aborted !== undefined && data.aborted !== true) ||
      !optionalCommit(data.commit)
    )
      return null;
  } else if (kind === 'error') {
    if (
      data.type !== 'error' ||
      !integers(data, ['pid', 'timestamp']) ||
      !oneOf(ERROR_ORIGINS, data.origin) ||
      typeof data.class !== 'string' ||
      !Array.isArray(data.frames) ||
      !data.frames.every(validErrorFrame) ||
      (data.code !== undefined && typeof data.code !== 'string') ||
      (data.message !== undefined && typeof data.message !== 'string') ||
      (data.traceId !== undefined && typeof data.traceId !== 'string') ||
      !optionalCommit(data.commit)
    )
      return null;
  } else if (kind === 'alert' && data.kind !== undefined) {
    if (!validNewSinceCommit(data) && !validRuleAlert(data)) return null;
  } else if (kind === 'regression') {
    // Only the dashboard sends it, always inside an SSE envelope.
    if (!envelope || !validRegression(data)) return null;
  } else if (kind === 'alert') {
    if (
      !integers(data, ['threshold', 'observed', 'windowStart', 'windowEnd']) ||
      typeof data.ruleId !== 'string' ||
      typeof data.metric !== 'string' ||
      !oneOf(['>', '>='], data.comparison) ||
      !oneOf(['firing', 'resolved'], data.state)
    )
      return null;
  } else {
    return null;
  }
  // The discriminated payload has been structurally validated above.
  return /** @type {Event} */ ({ event: kind, data });
}

/** How far ahead of the clock Pharn Node Diagnostics' record guard accepts a sample or error timestamp. */
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;
const ERROR_CODE = /^[A-Za-z0-9_]{1,64}$/;
const TRACE_ID = /^[0-9a-f]{32}$/;

/**
 * Whether Pharn Node Diagnostics' record guard (collector record-guard.ts, 0.4.0) uses a record that
 * parseRecord accepted. It rejects a sample or error dated more than 24 hours ahead of now, and
 * an error with an empty class, a code outside [A-Za-z0-9_]{1,64} or a trace id that is not 32
 * lowercase hex digits. A record it rejects never sets the process it follows.
 * @param {Event} record @param {number} [now]
 */
export function collectorAccepts(record, now = Date.now()) {
  if (record.event === 'sample') return record.data.timestamp <= now + MAX_FUTURE_MS;
  if (record.event !== 'error') return true;
  const { timestamp, class: name, code, traceId } = record.data;
  return (
    timestamp <= now + MAX_FUTURE_MS &&
    name !== '' &&
    (code === undefined || ERROR_CODE.test(code)) &&
    (traceId === undefined || TRACE_ID.test(traceId))
  );
}

/** @returns {Quality} */
export function quality() {
  return {
    invalidRecords: 0,
    ignoredLogs: 0,
    truncated: false,
    gaps: 0,
    stalledSamples: 0,
    stalledMs: 0,
    suspendedSamples: 0,
    suspendedMs: 0,
    loss: { known: false, initial: null, delta: { samples: 0, spans: 0 }, resets: 0 },
  };
}

const LINE_LIMIT = 1024 * 1024;
const BOM = 0xfeff;

/**
 * Splits input into lines and drops a leading byte order mark. A line over 1 MiB is skipped
 * with bounded memory and yielded as null, so each caller counts it as its evidence demands.
 * @param {AsyncIterable<Buffer | string>} input @returns {AsyncGenerator<string | null>}
 */
export async function* lines(input) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let started = false;
  let skipping = false;
  for await (const chunk of input) {
    pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (!started && pending) {
      started = true;
      if (pending.charCodeAt(0) === BOM) pending = pending.slice(1);
    }
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, end).replace(/\r$/, '');
      pending = pending.slice(end + 1);
      if (skipping) {
        skipping = false;
        yield null;
      } else yield Buffer.byteLength(line) > LINE_LIMIT ? null : line;
    }
    if (Buffer.byteLength(pending) > LINE_LIMIT) {
      skipping = true;
      pending = '';
    }
  }
  pending += decoder.end();
  if (skipping) yield null;
  else if (pending.trim()) yield pending.replace(/\r$/, '');
}

const recordKinds = ['header', 'sample', 'window', 'span', 'error', 'alert', 'regression'];

/**
 * True when a JSON object carries a Pharn Node Diagnostics field with the type Pharn Node Diagnostics writes. A string
 * timestamp or an unrelated "type" belongs to an ordinary structured log: `type: "error"` or
 * `type: "header"` counts only with a field the agent writes on that line, since application
 * logs use both values.
 * @param {unknown} raw
 */
function agentShaped(raw) {
  return (
    object(raw) &&
    (typeof raw.timestamp === 'number' ||
      object(raw.eventLoop) ||
      raw.type === 'span' ||
      (raw.type === 'header' &&
        (typeof raw.pid === 'number' || typeof raw.commitIgnored === 'number')) ||
      (raw.type === 'error' && (oneOf(ERROR_ORIGINS, raw.origin) || Array.isArray(raw.frames))) ||
      typeof raw.start === 'number' ||
      typeof raw.ruleId === 'string' ||
      raw.kind === 'new-since-commit')
  );
}

/**
 * agentShaped, or a known event name with a data field: an envelope even when its payload is
 * malformed. "error" and "header" are common log event names too, so those envelopes count only
 * when their payload would be Pharn Node Diagnostics data on a line of its own:
 * {"event":"error","data":{"msg":"db timeout"}} and {"event":"header","data":{"pid":1}} are logs.
 * @param {unknown} raw
 */
function pharnNodeDiagnosticsShaped(raw) {
  if (agentShaped(raw)) return true;
  if (!object(raw) || !oneOf(recordKinds, raw.event) || !Object.hasOwn(raw, 'data')) return false;
  return (raw.event !== 'error' && raw.event !== 'header') || agentShaped(raw.data);
}

/**
 * Whether a line that is not valid JSON looks like Pharn Node Diagnostics data, so it is corrupt rather than a
 * log. An "event" key counts unless its value is "error" or "header", the event names that also
 * need an agent field once parsed: a log cut mid-write, {"event":"error","data":{"msg":"db,
 * stays a log.
 * @param {string} line
 */
function unparsedPharnNodeDiagnostics(line) {
  return (
    line.trimStart().startsWith('{') &&
    (/"(?:timestamp|type|eventLoop|ruleId|start)"\s*:|"kind"\s*:\s*"new-since-commit"/.test(line) ||
      /"event"\s*:(?!\s*"(?:error|header)")/.test(line))
  );
}

/**
 * A null line is one the reader skipped for exceeding 1 MiB: corrupt data, never a log.
 * @param {string | null} line @returns {{kind: 'record', record: Event} | {kind: 'empty' | 'log' | 'invalid'}}
 */
export function classifyLine(line) {
  if (line === null) return { kind: 'invalid' };
  if (!line.trim()) return { kind: 'empty' };
  /** @type {unknown} */ let raw;
  try {
    raw = JSON.parse(line);
  } catch {
    // Preserve malformed Pharn Node Diagnostics JSON as corrupt data even when unrelated text logs are allowed.
    return { kind: unparsedPharnNodeDiagnostics(line) ? 'invalid' : 'log' };
  }
  const record = parseRecord(raw);
  if (record) return { kind: 'record', record };
  return { kind: pharnNodeDiagnosticsShaped(raw) ? 'invalid' : 'log' };
}

/**
 * Streams a whole file unless maxEvents is given: a default cap would truncate evidence, so
 * the summary keeps bounded per-span state instead (numbers only, with tracked routes capped
 * in summary.mjs). Live SSE keeps its own limit.
 * An aborted options.signal ends the read quietly; the caller records why it stopped. Each wait
 * for a line also ends on the signal: a read blocked on a pipe whose writer is silent does not
 * settle when the stream is destroyed, only when the writer writes or closes. One listener wakes
 * the current wait, so nothing accumulates per line, and it is removed when the read ends.
 * @param {string} path @param {Quality} status @param {{maxEvents?: number, allowLogs?: boolean, signal?: AbortSignal}} [options]
 */
export async function* fileEvents(path, status, options = {}) {
  const { signal } = options;
  // An aborted read opens nothing: a stream nobody reads would report a missing file as an
  // uncaught error, and opening a FIFO with no writer would keep the process alive.
  if (signal?.aborted) return;
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
  const iterator = lines(stream);
  /** @type {(value: undefined) => void} */
  let wake = () => {};
  const onAbort = () => wake(undefined);
  signal?.addEventListener('abort', onAbort, { once: true });
  let count = 0;
  try {
    while (!signal?.aborted) {
      /** @type {IteratorResult<string | null> | undefined} */
      const next = await new Promise((resolve, reject) => {
        wake = resolve;
        iterator.next().then(resolve, reject);
      });
      if (!next || next.done || signal?.aborted) break;
      const line = next.value;
      const classified = classifyLine(line);
      if (classified.kind === 'empty') continue;
      if (classified.kind !== 'record') {
        if (options.allowLogs && classified.kind === 'log') status.ignoredLogs += 1;
        else status.invalidRecords += 1;
        continue;
      }
      if (count >= (options.maxEvents ?? Infinity)) {
        status.truncated = true;
        break;
      }
      count += 1;
      yield classified.record;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stream.destroy();
  }
}

/** @param {number[]} values */
export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

const SPACING_LIMIT = 1000;

/**
 * The median spacing of the first 1,000 raw sample timestamps, for a run that judges gaps at an
 * interval it was given or defaulted (collect, rules). A median far from that interval can mean
 * the agent samples at another one, or long stalls: the agent's configured interval tells which.
 * The limit counts samples examined, so a later sample never changes the result.
 */
export function spacingTracker() {
  /** @type {number[]} */ const spacing = [];
  /** @type {number | undefined} */ let previous;
  let examined = 0;
  return {
    /** @param {Event} record */
    add(record) {
      if (record.event !== 'sample' || examined >= SPACING_LIMIT) return;
      examined += 1;
      const { timestamp } = record.data;
      if (previous !== undefined && timestamp > previous) spacing.push(timestamp - previous);
      previous = timestamp;
    },
    observedIntervalMs() {
      return median(spacing);
    },
  };
}

/**
 * The runtime stamps a raw sample when its interval closes and resets the event-loop
 * histogram on each read, so a sample stamped T measured (T - intervalMs, T].
 * @param {number} timestamp @param {number} intervalMs
 */
export function sampleInterval(timestamp, intervalMs) {
  return { startMs: timestamp - intervalMs, endMs: timestamp };
}

/**
 * Raw sample interval: explicit flag, then the interval a capture recorded in its manifest,
 * then declared conditions.intervalMs, then 1000.
 * @param {number | undefined} explicit @param {unknown} conditions @param {unknown} [recorded]
 * @returns {{intervalMs: number, source: import('./types.js').IntervalSource}}
 */
export function samplingInterval(explicit, conditions, recorded) {
  if (explicit !== undefined) return { intervalMs: explicit, source: 'flag' };
  if (positiveInteger(recorded)) return { intervalMs: recorded, source: 'manifest' };
  const declared = at(conditions, 'intervalMs');
  if (positiveInteger(declared)) return { intervalMs: declared, source: 'conditions' };
  return { intervalMs: 1000, source: 'default' };
}

/**
 * A raw sample that is late but explained by its own eventLoop.max is stalled, not a gap;
 * a resumed sample carrying suspendedMs was stopped externally and counts as suspended.
 * Increases in the cumulative `dropped` counters of consecutive samples, or of consecutive
 * windows with samples (a window carries its last sample's counters), add to the loss delta. Only raw
 * samples can make loss known: a window reports 0 for a counter its samples did not carry.
 * @param {Quality} status @param {number} intervalMs
 */
export function qualityTracker(status, intervalMs) {
  /** @type {LossCounters | undefined} */ let previousLoss;
  /** @type {LossCounters | undefined} */ let previousWindowLoss;
  /** @type {number | undefined} */ let previousSample;
  /** @type {number | undefined} */ let previousWindowEnd;
  let samples = 0;
  let withLoss = 0;
  /**
   * Add the increase from `previous` to `dropped`; after a counter reset the producer restarted
   * from 0, so its current counters are all records dropped since the restart.
   * @param {LossCounters | undefined} previous @param {LossCounters} dropped
   */
  const addLoss = (previous, dropped) => {
    if (!previous) return;
    const prevErrors = previous.errors ?? 0;
    const currErrors = dropped.errors ?? 0;
    const reset =
      dropped.samples < previous.samples ||
      dropped.spans < previous.spans ||
      currErrors < prevErrors;
    if (reset) status.loss.resets += 1;
    const base = reset ? { samples: 0, spans: 0 } : previous;
    status.loss.delta.samples = Math.min(
      Number.MAX_SAFE_INTEGER,
      status.loss.delta.samples + dropped.samples - base.samples,
    );
    status.loss.delta.spans = Math.min(
      Number.MAX_SAFE_INTEGER,
      status.loss.delta.spans + dropped.spans - base.spans,
    );
    if (dropped.errors !== undefined || status.loss.delta.errors !== undefined) {
      const baseErrors = reset ? 0 : prevErrors;
      status.loss.delta.errors = Math.min(
        Number.MAX_SAFE_INTEGER,
        (status.loss.delta.errors ?? 0) + currErrors - baseErrors,
      );
    }
  };
  return {
    /** @param {Event} record */
    add(record) {
      if (record.event === 'sample') {
        samples += 1;
        const { timestamp, dropped, suspendedMs } = record.data;
        if (suspendedMs !== undefined) {
          status.suspendedSamples += 1;
          status.suspendedMs = Math.min(Number.MAX_SAFE_INTEGER, status.suspendedMs + suspendedMs);
        }
        if (previousSample !== undefined) {
          const lateness = timestamp - previousSample - intervalMs;
          if (timestamp <= previousSample) status.gaps += 1;
          else if (lateness > intervalMs * 0.5) {
            if (suspendedMs !== undefined) {
              if (lateness > suspendedMs + intervalMs * 0.5) status.gaps += 1;
            } else if (lateness > record.data.eventLoop.max / 1e6 + intervalMs * 0.5) {
              // eventLoop.max is in nanoseconds; lateness is in milliseconds.
              status.gaps += 1;
            } else {
              status.stalledSamples += 1;
              status.stalledMs = Math.min(Number.MAX_SAFE_INTEGER, status.stalledMs + lateness);
            }
          }
        }
        previousSample = timestamp;
        if (dropped) {
          withLoss += 1;
          status.loss.initial ??= { ...dropped };
          addLoss(previousLoss, dropped);
          previousLoss = dropped;
        }
      } else if (record.event === 'window') {
        if (previousWindowEnd !== undefined && record.data.start !== previousWindowEnd)
          status.gaps += 1;
        previousWindowEnd = record.data.end;
        // An errors-only window (count 0, opened by an error before any sample) has no sample
        // to take counters from, so its zeros are not the agent's counters.
        if (record.data.dropped && record.data.count > 0) {
          addLoss(previousWindowLoss, record.data.dropped);
          previousWindowLoss = record.data.dropped;
        }
        if (record.data.suspended) {
          status.suspendedSamples = Math.min(
            Number.MAX_SAFE_INTEGER,
            status.suspendedSamples + record.data.suspended.count,
          );
          status.suspendedMs = Math.min(
            Number.MAX_SAFE_INTEGER,
            status.suspendedMs + record.data.suspended.totalMs,
          );
        }
      }
      status.loss.known = samples > 0 && withLoss === samples;
    },
  };
}
