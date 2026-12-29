import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  fileEvents,
  quality,
  qualityTracker,
  object,
  integer,
  positiveInteger,
  samplingInterval,
  sampleInterval,
  shorten,
  median,
} from './records.mjs';

/** @typedef {import('./types.js').Summary} Summary */
/** @typedef {import('./types.js').Event} Event */
/** @typedef {import('./types.js').Hotspot} Hotspot */
/** @typedef {import('./types.js').Route} Route */
/** @typedef {import('./types.js').IntervalSource} IntervalSource */
/** @typedef {import('./types.js').ErrorOrigin} ErrorOrigin */
/** @typedef {import('./types.js').NewSinceCommit} NewSinceCommit */

/** @param {number[]} values @param {number} p */
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

/** @param {number} before @param {number} after */
export function percentage(before, after) {
  return before === 0 ? null : ((after - before) / before) * 100;
}

const ROUTE_LIMIT = 20;
const ERROR_CLASS_LIMIT = 20;
const NEW_SINCE_COMMIT_LIMIT = 10;
const TRACKED_ERROR_CLASSES = 1000;
const TRACKED_COMMITS = 100;
const TRACKED_PIDS = 100;

// A recording can hold millions of distinct paths. Track the first TRACKED_ROUTE_LIMIT
// method and path pairs in recording order; later pairs share the reserved (other) id.
const TRACKED_ROUTE_LIMIT = 10_000;
const OTHER = '(other)';
const METHOD_PATTERN = /^[A-Za-z-]{1,32}$/;
const MEMORY_KEYS = new Set(['heapUsed', 'heapTotal', 'rss', 'external', 'arrayBuffers']);

/**
 * The only place a method and path become a route id.
 * @param {(value: string) => string} cut
 */
function routeIndex(cut) {
  /** @type {Map<string, number>} */ const ids = new Map();
  /** @type {{method: string, path: string}[]} */ const names = [];
  return {
    names,
    /** @param {string} method @param {string} path */
    id(method, path) {
      if (!METHOD_PATTERN.test(method)) method = OTHER;
      path = cut(path);
      const key = JSON.stringify([method, path]);
      const known = ids.get(key);
      if (known !== undefined) return known;
      if (names.length >= TRACKED_ROUTE_LIMIT) return TRACKED_ROUTE_LIMIT;
      const id = names.length;
      names.push({ method, path });
      ids.set(key, id);
      return id;
    },
  };
}

/**
 * @param {Map<number, {durations: number[], errors: number}>} groups
 * @param {{method: string, path: string}[]} names
 */
function routeBreakdown(groups, names) {
  /** @type {Route[]} */ const routes = [...groups].map(([id, group]) => ({
    method: id === TRACKED_ROUTE_LIMIT ? OTHER : names[id].method,
    path: id === TRACKED_ROUTE_LIMIT ? OTHER : names[id].path,
    count: group.durations.length,
    // Groups are never empty, so percentiles are numbers.
    p50Ns: /** @type {number} */ (percentile(group.durations, 0.5)),
    p99Ns: /** @type {number} */ (percentile(group.durations, 0.99)),
    maxNs: group.durations.reduce((max, value) => Math.max(max, value), 0),
    serverErrors: group.errors,
  }));
  /** @param {string} a @param {string} b */
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  routes.sort(
    (a, b) =>
      b.count - a.count || b.p99Ns - a.p99Ns || order(a.method, b.method) || order(a.path, b.path),
  );
  return {
    routes: routes.slice(0, ROUTE_LIMIT),
    distinctRoutes: groups.size,
    routesFolded: groups.has(TRACKED_ROUTE_LIMIT),
  };
}

/**
 * @param {AsyncIterable<Event>} events @param {string} source
 * @param {import('./types.js').Quality} status @param {number} [intervalMs]
 * @param {IntervalSource} [intervalSource] @returns {Promise<Summary>}
 */
export async function summarizeEvents(events, source, status, intervalMs, intervalSource) {
  const origin = intervalSource ?? (intervalMs === undefined ? 'default' : 'flag');
  intervalMs ??= 1000;
  const counts = {
    samples: 0,
    windows: 0,
    spans: 0,
    clientSpans: 0,
    alerts: 0,
    headers: 0,
    errors: 0,
    regressions: 0,
  };
  /** @type {NewSinceCommit[]} */ const newSinceCommit = [];
  /** @type {Summary['regression']} */ let regression = null;
  /** @type {Record<string, number>} */ const raw = {};
  /** @type {Record<string, number>} */ const aggregate = {};
  // Per span only numbers/flags are kept, in parallel arrays: start (ms), duration (ns), status, route id, aborted.
  /** @type {number[]} */ const spanStarts = [];
  /** @type {number[]} */ const spanDurations = [];
  /** @type {number[]} */ const spanStatuses = [];
  /** @type {number[]} */ const spanRoutes = [];
  /** @type {boolean[]} */ const spanAborted = [];
  let shortenedValues = 0;
  /** @param {string} value */
  const cut = (value) => {
    const result = shorten(value);
    if (result !== value) shortenedValues += 1;
    return result;
  };
  /** Only the validated fields: a report may carry others, and they would bypass `cut`. @param {import('./types.js').CommitMeasure} measure */
  const side = (measure) => ({
    commit: cut(measure.commit),
    value: measure.value,
    windows: measure.windows,
  });
  const routeIds = routeIndex(cut);
  /** @type {number[]} */ const spacing = [];
  /** @type {number | undefined} */ let previousTimestamp;
  /** @type {Map<string, Hotspot>} */ const sites = new Map();
  /** @type {Set<string>} */ const commitSet = new Set();
  /** @type {Set<number>} */ const pidSet = new Set();
  /** @type {Record<ErrorOrigin, number>} */ const errorsByOrigin = {
    uncaught: 0,
    rejection: 0,
    handled: 0,
  };
  /** @type {Map<string, number>} */ const errorClasses = new Map();
  // Errors whose class arrived after TRACKED_ERROR_CLASSES others: listed as one (other) class.
  let untrackedClassErrors = 0;
  let totalErrors = 0;
  // Errors whose origin and class were seen: every raw error line, but only the items a window
  // lists (its first 10), so byOrigin and classes describe `itemized` of `count` errors.
  let itemizedErrors = 0;
  /** @type {Record<string, number> | null} */ let firstRaw = null;
  /** @type {Record<string, number> | null} */ let lastRaw = null;
  /** @type {Record<string, number> | null} */ let firstWindow = null;
  /** @type {Record<string, number> | null} */ let lastWindow = null;
  let start = Infinity;
  let end = -Infinity;
  let spanStart = Infinity;
  let spanEnd = -Infinity;
  let windowSamples = 0;
  const tracker = qualityTracker(status, intervalMs);
  /** @param {Record<string, number>} into @param {string} key @param {number} value @param {'sum' | 'max'} [mode] */
  const fold = (into, key, value, mode = 'max') => {
    into[key] =
      mode === 'max'
        ? Math.max(into[key] ?? 0, value)
        : Math.min(Number.MAX_SAFE_INTEGER, (into[key] ?? 0) + value);
  };
  /** @param {Hotspot[] | undefined} hotspots */
  const addHotspots = (hotspots) => {
    for (const entry of hotspots ?? []) {
      const site = cut(entry.site);
      const previous = sites.get(site);
      sites.set(site, {
        site,
        events: Math.min(Number.MAX_SAFE_INTEGER, (previous?.events ?? 0) + entry.events),
        totalStall: Math.min(
          Number.MAX_SAFE_INTEGER,
          (previous?.totalStall ?? 0) + entry.totalStall,
        ),
        maxStall: Math.max(previous?.maxStall ?? 0, entry.maxStall),
      });
    }
  };
  /** @param {string | undefined} commit */
  const addCommit = (commit) => {
    if (commit && commitSet.size < TRACKED_COMMITS) commitSet.add(commit.toLowerCase());
  };
  /** @param {ErrorOrigin} errorOrigin @param {string} errorClass */
  const addErrorDetail = (errorOrigin, errorClass) => {
    itemizedErrors = Math.min(Number.MAX_SAFE_INTEGER, itemizedErrors + 1);
    errorsByOrigin[errorOrigin] = Math.min(
      Number.MAX_SAFE_INTEGER,
      errorsByOrigin[errorOrigin] + 1,
    );
    const name = cut(errorClass);
    const existing = errorClasses.get(name);
    if (existing !== undefined)
      errorClasses.set(name, Math.min(Number.MAX_SAFE_INTEGER, existing + 1));
    else if (errorClasses.size < TRACKED_ERROR_CLASSES) errorClasses.set(name, 1);
    else untrackedClassErrors = Math.min(Number.MAX_SAFE_INTEGER, untrackedClassErrors + 1);
  };
  for await (const record of events) {
    tracker.add(record);
    if (record.event === 'header') {
      counts.headers += 1;
      addCommit(record.data.commit);
    } else if (record.event === 'error') {
      counts.errors += 1;
      totalErrors = Math.min(Number.MAX_SAFE_INTEGER, totalErrors + 1);
      addErrorDetail(record.data.origin, record.data.class);
      addCommit(record.data.commit);
    } else if (record.event === 'sample' || record.event === 'window') {
      const isRaw = record.event === 'sample';
      if ((isRaw && counts.windows) || (!isRaw && counts.samples))
        throw new Error('summary cannot combine raw samples with already aggregated windows');
      const data = record.data;
      const metrics = isRaw ? raw : aggregate;
      counts[isRaw ? 'samples' : 'windows'] += 1;
      if (record.event === 'sample') {
        if (previousTimestamp !== undefined && record.data.timestamp > previousTimestamp)
          spacing.push(record.data.timestamp - previousTimestamp);
        previousTimestamp = record.data.timestamp;
        const interval = sampleInterval(record.data.timestamp, intervalMs);
        start = Math.min(start, interval.startMs);
        end = Math.max(end, interval.endMs);
        lastRaw = Object.fromEntries(
          Object.entries(record.data.memory).filter(([key]) => MEMORY_KEYS.has(key)),
        );
        firstRaw ??= lastRaw;
        addHotspots(record.data.backpressure.hotspots);
        if (record.data.pid !== undefined && pidSet.size < TRACKED_PIDS)
          pidSet.add(record.data.pid);
        fold(metrics, 'heapUsedMaxBytes', record.data.memory.heapUsed);
        fold(metrics, 'rssMaxBytes', record.data.memory.rss);
        fold(metrics, 'externalMaxBytes', record.data.memory.external);
        fold(metrics, 'arrayBuffersMaxBytes', record.data.memory.arrayBuffers);
        if (record.data.suspendedMs === undefined) {
          fold(metrics, 'eventLoopMaxNs', data.eventLoop.max);
          fold(metrics, 'maxSampleP99Ns', data.eventLoop.p99);
          fold(metrics, 'lagMeanSumNs', data.eventLoop.mean, 'sum');
          fold(metrics, 'lagMeanWeight', 1, 'sum');
        }
      } else {
        // An errors-only window (count 0, opened by an error before any sample) reports zeros
        // for memory it never measured, and its span was not measured either: like a raw error,
        // it does not widen the runtime period.
        if (record.data.count > 0) {
          start = Math.min(start, record.data.start);
          end = Math.max(end, record.data.end);
          lastWindow = {
            heapUsed: record.data.memory.heapUsedLast,
            rss: record.data.memory.rssLast,
          };
          firstWindow ??= lastWindow;
          fold(metrics, 'heapUsedMaxBytes', record.data.memory.heapUsedMax);
          fold(metrics, 'rssMaxBytes', record.data.memory.rssMax);
        }
        addHotspots(record.data.backpressure.hotspots);
        addCommit(record.data.commit);
        if (record.data.errors) {
          counts.errors = Math.min(
            Number.MAX_SAFE_INTEGER,
            counts.errors + record.data.errors.count,
          );
          totalErrors = Math.min(Number.MAX_SAFE_INTEGER, totalErrors + record.data.errors.count);
          for (const item of record.data.errors.items) addErrorDetail(item.origin, item.class);
        }
        const activeSamples = Math.max(0, record.data.count - (record.data.suspended?.count ?? 0));
        if (activeSamples > 0) {
          fold(metrics, 'eventLoopMaxNs', data.eventLoop.max);
          fold(metrics, 'maxSampleP99Ns', data.eventLoop.p99);
          fold(metrics, 'lagMeanSumNs', record.data.eventLoop.mean * activeSamples, 'sum');
          fold(metrics, 'lagMeanWeight', activeSamples, 'sum');
        }
        fold(metrics, 'lateSamples', record.data.late, 'sum');
        windowSamples = Math.min(Number.MAX_SAFE_INTEGER, windowSamples + record.data.count);
      }
      fold(metrics, 'gcCount', data.gc.count, 'sum');
      fold(metrics, 'gcTotalPauseNs', data.gc.totalPause, 'sum');
      fold(metrics, 'gcMaxPauseNs', data.gc.maxPause);
      fold(metrics, 'backpressureEvents', data.backpressure.events, 'sum');
      fold(metrics, 'backpressureTotalStallNs', data.backpressure.totalStall, 'sum');
      fold(metrics, 'backpressureMaxStallNs', data.backpressure.maxStall);
    } else if (record.event === 'span') {
      counts.spans += 1;
      addCommit(record.data.commit);
      // A request the app sent is not one it served: it belongs in no request metric.
      if (record.data.kind === 'client') {
        counts.clientSpans += 1;
        continue;
      }
      const startMs = record.data.startTimeMs;
      const endMs = startMs + record.data.durationNs / 1_000_000;
      spanStarts.push(startMs);
      spanDurations.push(record.data.durationNs);
      spanStatuses.push(record.data.statusCode);
      spanRoutes.push(routeIds.id(record.data.method, record.data.path));
      spanAborted.push(record.data.aborted === true);
      spanStart = Math.min(spanStart, startMs);
      spanEnd = Math.max(spanEnd, endMs);
    } else if (record.event === 'regression') {
      counts.regressions += 1;
      // Each report is a fresh comparison of the two latest commits: the last one stands.
      regression = record.data.comparisons.map((item) => ({
        measure: item.measure,
        verdict: item.verdict,
        previous: side(item.previous),
        current: side(item.current),
      }));
    } else {
      counts.alerts += 1;
      const alert = record.data;
      if (
        'kind' in alert &&
        alert.kind === 'new-since-commit' &&
        newSinceCommit.length < NEW_SINCE_COMMIT_LIMIT
      )
        newSinceCommit.push({
          signature: cut(alert.signature),
          class: cut(alert.class),
          commit: cut(alert.commit),
          previousCommit: cut(alert.previousCommit),
          requests: alert.requests,
          memory: alert.memory,
        });
    }
  }
  const metrics = counts.samples ? raw : aggregate;
  const mean =
    (metrics.lagMeanWeight ?? 0) > 0
      ? Math.floor(metrics.lagMeanSumNs / metrics.lagMeanWeight)
      : null;
  delete metrics.lagMeanSumNs;
  delete metrics.lagMeanWeight;
  const durationMs = Number.isFinite(start) ? Math.max(0, end - start) : 0;
  // Dashboard spans and windows have independent retention. Align requests only after
  // all records have established the runtime interval, regardless of arrival order.
  // Timestamps are whole milliseconds while durationNs is not: a span drained at the last
  // tick can end a fraction of a millisecond after it, so compare its end in milliseconds.
  /** @type {number[]} */ const durations = [];
  let errors = 0;
  let abortedRequests = 0;
  /** @type {Map<number, {durations: number[], errors: number}>} */ const groups = new Map();
  for (let i = 0; i < spanStarts.length; i++) {
    const startMs = spanStarts[i];
    const durationNs = spanDurations[i];
    const endMs = Math.floor(startMs + durationNs / 1_000_000);
    if (!(startMs >= start && startMs <= end && endMs <= end)) continue;
    const failed = spanStatuses[i] >= 500;
    durations.push(durationNs);
    if (failed) errors += 1;
    if (spanAborted[i]) abortedRequests += 1;
    let group = groups.get(spanRoutes[i]);
    if (!group) groups.set(spanRoutes[i], (group = { durations: [], errors: 0 }));
    group.durations.push(durationNs);
    if (failed) group.errors += 1;
  }
  const { routes, distinctRoutes, routesFolded } = routeBreakdown(groups, routeIds.names);
  /** @param {string} a @param {string} b */
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const topErrorClasses = [...errorClasses.entries()]
    .map(([errorClass, count]) => ({ class: errorClass, count }))
    .concat(untrackedClassErrors ? [{ class: OTHER, count: untrackedClassErrors }] : [])
    .sort((a, b) => b.count - a.count || order(a.class, b.class))
    .slice(0, ERROR_CLASS_LIMIT);
  return {
    schemaVersion: 1,
    command: 'summarize',
    source,
    period: {
      startMs: Number.isFinite(start) ? start : null,
      endMs: Number.isFinite(end) ? end : null,
      durationMs,
    },
    counts,
    coverage: {
      format: counts.samples ? 'samples' : counts.windows ? 'windows' : null,
      samplingIntervalMs: counts.samples ? intervalMs : null,
      samplingIntervalSource: counts.samples ? origin : null,
      observedIntervalMs: counts.samples ? median(spacing) : null,
      sampleCount: counts.samples || windowSamples,
    },
    requests: {
      period: {
        startMs: Number.isFinite(spanStart) ? spanStart : null,
        endMs: Number.isFinite(spanEnd) ? spanEnd : null,
        durationMs: Number.isFinite(spanStart) ? Math.max(0, spanEnd - spanStart) : 0,
      },
      inPeriod: durations.length,
      outsidePeriod: counts.spans - counts.clientSpans - durations.length,
      selection: 'fully-contained-in-runtime-period',
      routes,
      distinctRoutes,
      routesFolded,
    },
    quality: { ...status, shortenedValues },
    metrics: {
      ...metrics,
      // Missing when every sample was suspended: no event-loop value was measured.
      eventLoopMaxNs: metrics.eventLoopMaxNs ?? null,
      maxSampleP99Ns: metrics.maxSampleP99Ns ?? null,
      eventLoopMeanNs: mean,
      externalMaxBytes: metrics.externalMaxBytes ?? null,
      arrayBuffersMaxBytes: metrics.arrayBuffersMaxBytes ?? null,
      observedRequestP50Ns: percentile(durations, 0.5),
      observedRequestP99Ns: percentile(durations, 0.99),
      observedRequestRatePerSecond: durationMs > 0 ? (durations.length * 1000) / durationMs : null,
      observedServerErrors: durations.length ? errors : null,
      observedAbortedRequests: durations.length ? abortedRequests : null,
    },
    memory: {
      first: counts.samples ? firstRaw : firstWindow,
      last: counts.samples ? lastRaw : lastWindow,
    },
    hotspots: [...sites.values()].sort((a, b) => b.totalStall - a.totalStall).slice(0, 20),
    commits: [...commitSet],
    pids: [...pidSet],
    newSinceCommit,
    regression,
    errors: {
      count: totalErrors,
      itemized: itemizedErrors,
      byOrigin: errorsByOrigin,
      classes: topErrorClasses,
    },
    conditions: null,
  };
}

/** @param {string} file @param {{maxEvents?: number, allowLogs?: boolean, intervalMs?: number, manifest?: string}} [options] */
export async function summarizeFile(file, options = {}) {
  /** @type {Record<string, unknown> | undefined} */ let manifest;
  if (options.manifest) {
    /** @type {unknown} */ const input = JSON.parse(await readFile(options.manifest, 'utf8'));
    if (
      !object(input) ||
      input.schemaVersion !== 1 ||
      !object(input.quality) ||
      !integer(input.quality.invalidRecords) ||
      !integer(input.quality.ignoredLogs) ||
      (input.events !== undefined && !integer(input.events))
    )
      throw new Error('unsupported capture manifest');
    manifest = input;
  }
  const interval = samplingInterval(options.intervalMs, manifest?.conditions, manifest?.intervalMs);
  const status = quality();
  // Event envelopes read, once each: a window listing several errors is one (counts.errors is not).
  let read = 0;
  async function* counted() {
    for await (const record of fileEvents(file, status, options)) {
      read += 1;
      yield record;
    }
  }
  const result = await summarizeEvents(
    counted(),
    resolve(file),
    status,
    interval.intervalMs,
    interval.source,
  );
  if (manifest && object(manifest.quality)) {
    const previous = manifest.quality;
    result.quality.invalidRecords += Number(previous.invalidRecords);
    result.quality.ignoredLogs += Number(previous.ignoredLogs);
    result.quality.truncated ||= previous.truncated === true;
    if (object(manifest.source) && manifest.source.kind === 'sse')
      result.quality.loss.known = false;
    if (manifest.termination !== 'duration' && manifest.termination !== 'eof')
      result.quality.truncated = true;
    // Only a whole read is counted: status.truncated means --max-events stopped it early.
    if (!status.truncated && manifest.events !== undefined && manifest.events !== read)
      result.quality.eventCountMismatch = { manifest: Number(manifest.events), read };
    result.conditions = object(manifest.conditions) ? manifest.conditions : null;
  }
  return result;
}

/** @param {Summary} summary */
export function evidenceProblems(summary) {
  const reasons = [];
  const q = summary.quality;
  if (!summary.counts.samples && !summary.counts.windows) reasons.push('no runtime metrics');
  if (summary.period.durationMs <= 0) reasons.push('no measurement interval');
  if (q.invalidRecords) reasons.push('invalid records');
  if (q.truncated) reasons.push('capture was truncated');
  if (q.eventCountMismatch) reasons.push('event count differs from capture manifest');
  if (q.gaps) reasons.push('measurement gaps');
  if (q.suspendedSamples) reasons.push('process was suspended during measurement');
  if (summary.pids.length > 1) reasons.push('samples from more than one process');
  if (!q.loss.known) reasons.push('record loss is unknown');
  if (q.loss.resets) reasons.push('loss counters reset');
  if (q.loss.delta.samples || q.loss.delta.spans || q.loss.delta.errors)
    reasons.push('records were dropped');
  if (summary.requests.outsidePeriod) reasons.push('request evidence outside runtime interval');
  const { format, samplingIntervalMs, observedIntervalMs } = summary.coverage;
  if (
    format === 'samples' &&
    samplingIntervalMs !== null &&
    observedIntervalMs !== null &&
    !matchesCoverage(observedIntervalMs, samplingIntervalMs)
  )
    reasons.push('sampling interval differs from observed sample spacing');
  return reasons;
}

// Relative tolerance accepts minor scheduling jitter without allowing a whole missing
// interval in a short recording. It applies to durations, sample coverage and spacing.
const COVERAGE_TOLERANCE = 0.05;

/** @param {number} observed @param {number} expected */
function matchesCoverage(observed, expected) {
  return Math.abs(observed - expected) <= Math.max(observed, expected) * COVERAGE_TOLERANCE;
}

/** Time covered by raw samples: each sample covers one interval, plus the time its stalls or stops delayed. @param {Summary} summary */
function sampleCoverageMs(summary) {
  const { sampleCount, samplingIntervalMs } = summary.coverage;
  return (
    sampleCount * (samplingIntervalMs ?? 0) +
    summary.quality.stalledMs +
    summary.quality.suspendedMs
  );
}

/** @param {Summary} summary */
function coverageProblems(summary) {
  /** @type {string[]} */ const reasons = [];
  const conditions = summary.conditions;
  if (!conditions) return reasons;
  const expectedDuration = conditions.durationMs;
  const expectedInterval = conditions.intervalMs;
  if (
    typeof expectedDuration !== 'number' ||
    !Number.isSafeInteger(expectedDuration) ||
    expectedDuration <= 0
  )
    reasons.push('invalid condition: durationMs');
  else {
    if (!matchesCoverage(summary.period.durationMs, expectedDuration))
      reasons.push('recorded duration differs from declared durationMs');
    if (
      summary.coverage.format === 'samples' &&
      summary.coverage.samplingIntervalMs !== null &&
      !matchesCoverage(sampleCoverageMs(summary), expectedDuration)
    )
      reasons.push('recorded sample coverage differs from declared durationMs');
  }
  if (
    typeof expectedInterval !== 'number' ||
    !Number.isSafeInteger(expectedInterval) ||
    expectedInterval <= 0
  )
    reasons.push('invalid condition: intervalMs');
  else if (
    summary.coverage.format === 'samples' &&
    expectedInterval !== summary.coverage.samplingIntervalMs
  )
    reasons.push('recorded sampling interval differs from declared intervalMs');
  return reasons;
}

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// Declared values compare accepts; coverageProblems checks durationMs and intervalMs.
/** @type {Record<string, (value: unknown) => boolean>} */
const CONDITION_RULES = {
  workload: text,
  concurrency: integer,
  requests: integer,
  warmupMs: integer,
  nodeVersion: text,
  machine: (value) =>
    text(value) ||
    (object(value) &&
      Object.keys(value).length > 0 &&
      Object.values(value).every((member) => text(member) || typeof member === 'number')),
  windowMs: positiveInteger,
};

/** Declared conditions with an unusable value; an absent key is a missing condition. @param {Summary} summary */
function conditionProblems(summary) {
  const conditions = summary.conditions;
  if (!conditions) return [];
  return Object.entries(CONDITION_RULES)
    .filter(([key, valid]) => conditions[key] !== undefined && !valid(conditions[key]))
    .map(([key]) => 'invalid condition: ' + key);
}

/** @param {Summary} before @param {Summary} after */
export function compareSummaries(before, after) {
  const reasons = [
    ...evidenceProblems(before).map((r) => 'before: ' + r),
    ...evidenceProblems(after).map((r) => 'after: ' + r),
    ...coverageProblems(before).map((r) => 'before: ' + r),
    ...coverageProblems(after).map((r) => 'after: ' + r),
    ...conditionProblems(before).map((r) => 'before: ' + r),
    ...conditionProblems(after).map((r) => 'after: ' + r),
  ];
  if (!matchesCoverage(before.period.durationMs, after.period.durationMs))
    reasons.push('different recorded measurement durations');
  if (
    before.coverage.format === 'samples' &&
    after.coverage.format === 'samples' &&
    !matchesCoverage(sampleCoverageMs(before), sampleCoverageMs(after))
  )
    reasons.push('different recorded sample coverage');
  const keys = [
    'workload',
    'concurrency',
    'requests',
    'warmupMs',
    'durationMs',
    'nodeVersion',
    'machine',
    'intervalMs',
    'windowMs',
  ];
  if (!before.conditions || !after.conditions) reasons.push('measurement conditions are missing');
  else {
    for (const key of keys) {
      if (before.conditions[key] === undefined || after.conditions[key] === undefined)
        reasons.push('missing condition: ' + key);
      else if (JSON.stringify(before.conditions[key]) !== JSON.stringify(after.conditions[key]))
        reasons.push('different condition: ' + key);
    }
  }
  /** @type {Record<string, {before: number | null, after: number | null, delta: number | null, percent: number | null}>} */ const deltas =
    {};
  for (const key of new Set([...Object.keys(before.metrics), ...Object.keys(after.metrics)])) {
    const a = before.metrics[key] ?? null;
    const b = after.metrics[key] ?? null;
    deltas[key] = {
      before: a,
      after: b,
      delta: a === null || b === null ? null : b - a,
      percent: a === null || b === null ? null : percentage(a, b),
    };
  }
  return {
    schemaVersion: 1,
    command: 'compare',
    comparable: reasons.length === 0,
    verdict: reasons.length ? 'inconclusive' : 'requires-goal-assessment',
    reasons,
    deltas,
    before,
    after,
  };
}
