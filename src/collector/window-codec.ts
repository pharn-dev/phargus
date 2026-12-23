import type { AgentLossCounters, BackpressureHotspot, GcSample } from '../agent/index.js';
import { isCommit } from '../agent/commit.js';
import type { ErrorRecord } from '../agent/error-record.js';
import { MAX_DEOPT_STRING_LENGTH, MAX_WINDOW_DEOPTS, type WindowDeopts } from './deopts.js';
import { parseErrorRecord } from './error-record.js';
import { symbolizationFieldsOf } from './error-symbolization.js';
import {
  GC_KINDS,
  MAX_HOTSPOT_SITE_LENGTH,
  MAX_WINDOW_ERRORS,
  MAX_WINDOW_HOTSPOTS,
  windowErrorOf,
  type AggregatedWindow,
  type WindowError,
  type WindowErrors,
} from './window.js';
import { MAX_WINDOW_ROUTE_LENGTH, MAX_WINDOW_ROUTES, type WindowRoutes } from './window-routes.js';

/** One window as one NDJSON line, newline included. */
export function serializeWindow(window: AggregatedWindow): string {
  return `${JSON.stringify(window)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function int(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

/**
 * A persisted window's hotspots: an empty list when the field is absent (a line written before
 * windows kept them), undefined when it is present but not a list of at most MAX_WINDOW_HOTSPOTS
 * entries, each a site of at most MAX_HOTSPOT_SITE_LENGTH characters and three safe integers.
 */
function hotspotsOf(value: unknown): BackpressureHotspot[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_WINDOW_HOTSPOTS) {
    return undefined;
  }
  const hotspots: BackpressureHotspot[] = [];
  for (const entry of value as unknown[]) {
    if (!isRecord(entry)) {
      return undefined;
    }
    const { site } = entry;
    const events = int(entry.events);
    const totalStall = int(entry.totalStall);
    const maxStall = int(entry.maxStall);
    if (
      typeof site !== 'string' ||
      site.length > MAX_HOTSPOT_SITE_LENGTH ||
      events === undefined ||
      totalStall === undefined ||
      maxStall === undefined
    ) {
      return undefined;
    }
    hotspots.push({ site, events, totalStall, maxStall });
  }
  return hotspots;
}

/**
 * A persisted window's drop counters: zeros when the field is absent (a line written before windows
 * kept them), undefined when it is present but not two non-negative safe integers (plus an optional
 * third, `errors`, kept only when above 0).
 */
function droppedOf(value: unknown): AgentLossCounters | undefined {
  if (value === undefined) {
    return { samples: 0, spans: 0 };
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const samples = int(value.samples);
  const spans = int(value.spans);
  if (samples === undefined || samples < 0 || spans === undefined || spans < 0) {
    return undefined;
  }
  if (value.errors === undefined) {
    return { samples, spans };
  }
  const errors = int(value.errors);
  if (errors === undefined || errors < 0) {
    return undefined;
  }
  return errors === 0 ? { samples, spans } : { samples, spans, errors };
}

/**
 * `record` with each frame's symbolization fields (`inApp`, `path`, `unmapped`) read back from the
 * persisted `entry`, or undefined when one is malformed. `parseErrorRecord` keeps the agent's fields
 * only, and the frames it kept are the first ones of `entry.frames`, in order.
 */
function withSymbolization(record: ErrorRecord, entry: unknown): ErrorRecord | undefined {
  const raw = (entry as { frames: unknown[] }).frames;
  const frames: ErrorRecord['frames'] = [];
  for (const [index, frame] of record.frames.entries()) {
    const value = raw[index];
    const fields = isRecord(value) ? symbolizationFieldsOf(value) : undefined;
    if (fields === undefined) {
      return undefined;
    }
    frames.push({ ...frame, ...fields });
  }
  return { ...record, frames };
}

/**
 * A persisted window's errors: 'absent' when the field is absent (a window without errors, or a line
 * written before windows kept them), undefined when it is present but not a count and a list of at
 * most MAX_WINDOW_ERRORS errors that `parseErrorRecord` accepts (each with an optional `commit` of 7
 * to 40 hexadecimal characters, and frames whose symbolization fields are well formed), no longer
 * than the count.
 */
function errorsOf(value: unknown): WindowErrors | 'absent' | undefined {
  if (value === undefined) {
    return 'absent';
  }
  if (!isRecord(value) || !Array.isArray(value.items) || value.items.length > MAX_WINDOW_ERRORS) {
    return undefined;
  }
  const count = int(value.count);
  if (count === undefined || count < value.items.length) {
    return undefined;
  }
  const items: WindowError[] = [];
  for (const entry of value.items as unknown[]) {
    const parsed = isRecord(entry)
      ? parseErrorRecord({ ...entry, type: 'error', pid: 0 }, Number.MAX_SAFE_INTEGER)
      : undefined;
    const record = parsed === undefined ? undefined : withSymbolization(parsed, entry);
    const commit = isRecord(entry) ? entry.commit : undefined;
    if (record === undefined || (commit !== undefined && !isCommit(commit))) {
      return undefined;
    }
    items.push(
      windowErrorOf(commit === undefined ? record : { ...record, commit: commit.toLowerCase() }),
    );
  }
  return { count, items };
}

/**
 * A persisted window's suspensions: 'absent' when the field is absent, undefined when it is present
 * but not a positive count and a non-negative total of milliseconds, both safe integers.
 */
function suspendedOf(value: unknown): { count: number; totalMs: number } | 'absent' | undefined {
  if (value === undefined) {
    return 'absent';
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const count = int(value.count);
  const totalMs = int(value.totalMs);
  return count === undefined || count < 1 || totalMs === undefined || totalMs < 0
    ? undefined
    : { count, totalMs };
}

/**
 * An optional figure of a persisted window: 'absent' when the field is absent (a line written before
 * windows kept it), undefined when it is present but not a non-negative safe integer.
 */
function optionalFigureOf(value: unknown): number | 'absent' | undefined {
  if (value === undefined) {
    return 'absent';
  }
  const figure = int(value);
  return figure === undefined || figure < 0 ? undefined : figure;
}

/**
 * A persisted window's GC counts by kind: 'absent' when the field is absent (a line written before
 * windows kept them), undefined when it is present but not a non-negative safe integer for each kind.
 */
function gcKindsOf(value: unknown): GcSample['kinds'] | 'absent' | undefined {
  if (value === undefined) {
    return 'absent';
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const kinds: GcSample['kinds'] = { minor: 0, major: 0, incremental: 0, weakcb: 0 };
  for (const kind of GC_KINDS) {
    const count = int(value[kind]);
    if (count === undefined || count < 0) {
      return undefined;
    }
    kinds[kind] = count;
  }
  return kinds;
}

/** A persisted function name or reason, or undefined when it is not one a window could hold. */
function deoptStringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_DEOPT_STRING_LENGTH ? value : undefined;
}

/**
 * A persisted window's deoptimizations: 'absent' when the field is absent (a window without any, or
 * a line written before windows kept them), undefined when it is present but not a positive count, a
 * `dropped` from 0 to that count and at most MAX_WINDOW_DEOPTS functions, each with a positive count
 * and a name and reason of at most MAX_DEOPT_STRING_LENGTH characters.
 */
function deoptsOf(value: unknown): WindowDeopts | 'absent' | undefined {
  if (value === undefined) {
    return 'absent';
  }
  if (!isRecord(value) || !Array.isArray(value.functions)) {
    return undefined;
  }
  const count = int(value.count);
  const dropped = int(value.dropped);
  if (
    count === undefined ||
    count < 1 ||
    dropped === undefined ||
    dropped < 0 ||
    dropped > count ||
    value.functions.length > MAX_WINDOW_DEOPTS
  ) {
    return undefined;
  }
  const functions: WindowDeopts['functions'] = [];
  for (const entry of value.functions as unknown[]) {
    if (!isRecord(entry)) {
      return undefined;
    }
    const name = deoptStringOf(entry.name);
    const reason = deoptStringOf(entry.reason);
    const times = int(entry.count);
    if (name === undefined || reason === undefined || times === undefined || times < 1) {
      return undefined;
    }
    functions.push({ name, count: times, reason });
  }
  return { count, dropped, functions };
}

/**
 * A persisted window's request time by route: 'absent' when the field is absent (a window without a
 * templated span, or a line written before windows kept them), undefined when it is present but not a
 * non-negative `dropped` and at most MAX_WINDOW_ROUTES items, each with a route of at most
 * MAX_WINDOW_ROUTE_LENGTH characters, a positive count and a non-negative median, and no route twice.
 */
function routesOf(value: unknown): WindowRoutes | 'absent' | undefined {
  if (value === undefined) {
    return 'absent';
  }
  if (!isRecord(value) || !Array.isArray(value.items) || value.items.length > MAX_WINDOW_ROUTES) {
    return undefined;
  }
  const dropped = int(value.dropped);
  if (dropped === undefined || dropped < 0) {
    return undefined;
  }
  const items: WindowRoutes['items'] = [];
  const seen = new Set<string>();
  for (const entry of value.items as unknown[]) {
    if (!isRecord(entry)) {
      return undefined;
    }
    const { route } = entry;
    const count = int(entry.count);
    const medianNs = int(entry.medianNs);
    if (
      typeof route !== 'string' ||
      route.length > MAX_WINDOW_ROUTE_LENGTH ||
      seen.has(route) ||
      count === undefined ||
      count < 1 ||
      medianNs === undefined ||
      medianNs < 0
    ) {
      return undefined;
    }
    seen.add(route);
    items.push({ route, count, medianNs });
  }
  return { dropped, items };
}

/**
 * Parse one line back into a window. Returns undefined for anything that is not valid JSON, that
 * lacks a safe integer in any field, whose optional `commit` is not 7 to 40 hexadecimal characters,
 * or whose optional `eventLoop.min`, `eventLoop.p50`, `gc.kinds`, `errors`, `suspended`, `deopts` or
 * `routes` is malformed; the result holds exactly the known fields.
 */
export function parseWindowLine(line: string): AggregatedWindow | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  const { eventLoop, memory, gc, backpressure } = raw;
  if (!isRecord(eventLoop) || !isRecord(memory) || !isRecord(gc) || !isRecord(backpressure)) {
    return undefined;
  }
  const start = int(raw.start);
  const end = int(raw.end);
  const count = int(raw.count);
  const late = int(raw.late);
  const elMax = int(eventLoop.max);
  const elP99 = int(eventLoop.p99);
  const elMean = int(eventLoop.mean);
  const elMin = optionalFigureOf(eventLoop.min);
  const elP50 = optionalFigureOf(eventLoop.p50);
  const heapLast = int(memory.heapUsedLast);
  const heapMax = int(memory.heapUsedMax);
  const rssLast = int(memory.rssLast);
  const rssMax = int(memory.rssMax);
  const gcCount = int(gc.count);
  const gcTotal = int(gc.totalPause);
  const gcMax = int(gc.maxPause);
  const gcKinds = gcKindsOf(gc.kinds);
  const bpEvents = int(backpressure.events);
  const bpTotal = int(backpressure.totalStall);
  const bpMax = int(backpressure.maxStall);
  const bpHotspots = hotspotsOf(backpressure.hotspots);
  const dropped = droppedOf(raw.dropped);
  const { commit } = raw;
  const errors = errorsOf(raw.errors);
  const suspended = suspendedOf(raw.suspended);
  const deopts = deoptsOf(raw.deopts);
  const routes = routesOf(raw.routes);
  if (
    (commit !== undefined && !isCommit(commit)) ||
    start === undefined ||
    end === undefined ||
    count === undefined ||
    late === undefined ||
    elMax === undefined ||
    elP99 === undefined ||
    elMean === undefined ||
    elMin === undefined ||
    elP50 === undefined ||
    heapLast === undefined ||
    heapMax === undefined ||
    rssLast === undefined ||
    rssMax === undefined ||
    gcCount === undefined ||
    gcTotal === undefined ||
    gcMax === undefined ||
    gcKinds === undefined ||
    bpEvents === undefined ||
    bpTotal === undefined ||
    bpMax === undefined ||
    bpHotspots === undefined ||
    dropped === undefined ||
    errors === undefined ||
    suspended === undefined ||
    deopts === undefined ||
    routes === undefined
  ) {
    return undefined;
  }
  return {
    start,
    end,
    count,
    late,
    eventLoop: {
      max: elMax,
      p99: elP99,
      mean: elMean,
      ...(elMin === 'absent' ? {} : { min: elMin }),
      ...(elP50 === 'absent' ? {} : { p50: elP50 }),
    },
    memory: { heapUsedLast: heapLast, heapUsedMax: heapMax, rssLast, rssMax },
    gc: {
      count: gcCount,
      totalPause: gcTotal,
      maxPause: gcMax,
      ...(gcKinds === 'absent' ? {} : { kinds: gcKinds }),
    },
    backpressure: {
      events: bpEvents,
      totalStall: bpTotal,
      maxStall: bpMax,
      hotspots: bpHotspots,
    },
    dropped,
    ...(commit === undefined ? {} : { commit: commit.toLowerCase() }),
    ...(errors === 'absent' ? {} : { errors }),
    ...(suspended === 'absent' ? {} : { suspended }),
    ...(deopts === 'absent' ? {} : { deopts }),
    ...(routes === 'absent' ? {} : { routes }),
  };
}
