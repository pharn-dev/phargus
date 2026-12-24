import type {
  AgentLossCounters,
  AgentSample,
  BackpressureHotspot,
  ErrorRecord,
  GcSample,
} from '../agent/index.js';
import { truncToNonNegativeInt } from '../agent/int.js';
import type { WindowDeopts } from './deopts.js';
import { errorSignature, type ErrorSignatureFlag } from './error-signature.js';
import type { WindowRoutes } from './window-routes.js';

/** Errors a closed window lists: the first ones it received. Every error still counts in `count`. */
export const MAX_WINDOW_ERRORS = 10;

/**
 * An error a window lists: the error line without its `type` and `pid`, plus its signature
 * (`errorSignature`, computed from the frames as the window received them) and, only when the
 * signature is unstable, its non-empty `signatureFlags`.
 */
export type WindowError = Omit<ErrorRecord, 'type' | 'pid'> & {
  signature: string;
  signatureFlags?: ErrorSignatureFlag[];
};

/**
 * The errors a window received, from every process on the stream: how many, and the first
 * MAX_WINDOW_ERRORS of them, each with the commit its own process named.
 */
export type WindowErrors = { count: number; items: WindowError[] };

/** Hotspots a closed window keeps: the top ones by `totalStall`. */
export const MAX_WINDOW_HOTSPOTS = 5;

/** Longest hotspot `site` a window keeps, in UTF-16 code units; longer sites are cut. */
export const MAX_HOTSPOT_SITE_LENGTH = 256;

/**
 * Distinct sites one open window tracks. A hotspot for a new site arriving once the map is full is
 * left out of the window's hotspots (its stalls still count in `events` and `totalStall`), so a
 * window's memory stays bounded whatever the input holds.
 */
export const MAX_TRACKED_SITES = 64;

/** The GC kinds the agent counts, one counter each in a window's `gc.kinds`. */
export const GC_KINDS = ['minor', 'major', 'incremental', 'weakcb'] as const;

type SiteStats = { events: number; totalStall: number; maxStall: number };

/** One closed aggregation window. Lag and stalls are nanoseconds, memory is bytes. All integers. */
export type AggregatedWindow = {
  start: number;
  end: number;
  count: number;
  late: number;
  /**
   * `max`, `p99`, `p50` and `min` are each the largest of the samples' values, so `p99` and `p50`
   * are not percentiles over the window and `min` is not its smallest delay. `mean` is the mean of
   * the samples' means, rounded down. `min` and `p50` are absent only in a window restored from a
   * file written by 0.4.x or earlier.
   */
  eventLoop: { max: number; p99: number; mean: number; min?: number; p50?: number };
  memory: { heapUsedLast: number; heapUsedMax: number; rssLast: number; rssMax: number };
  /**
   * `kinds` adds up the samples' counts by kind. It can total less than `count`: a collection of a
   * kind the agent does not know counts only there. Absent only in a window restored from a file
   * written by 0.4.x or earlier.
   */
  gc: { count: number; totalPause: number; maxPause: number; kinds?: GcSample['kinds'] };
  backpressure: {
    events: number;
    totalStall: number;
    maxStall: number;
    hotspots: BackpressureHotspot[];
  };
  /** The agent's cumulative drop counters from the window's last sample (0 when missing). */
  dropped: AgentLossCounters;
  /** The commit the followed process ran, from its header line; absent when it named none. */
  commit?: string;
  /**
   * Error lines received while the window was open, from every process on the stream; absent when
   * there were none.
   */
  errors?: WindowErrors;
  /**
   * Samples taken right after the process resumed from a stop (they carry `suspendedMs`), and the
   * milliseconds the process spent stopped; absent when there were none. Their event-loop figures
   * are left out of `eventLoop`.
   */
  suspended?: { count: number; totalMs: number };
  /**
   * V8 `--trace-deopt` bailout lines received since the previous window closed; absent when there
   * were none. The lines carry no time and no pid, so every process and worker thread on the stream
   * counts.
   */
  deopts?: WindowDeopts;
  /**
   * Request time by route template, over the spans received since the previous window closed that
   * carry one; absent when no span carried a template. Spans carry no pid, so every process on the
   * stream counts. Never holds a request path.
   */
  routes?: WindowRoutes;
};

/** The open, mutable state of a window while samples are still being added. */
export type WindowAccumulator = {
  start: number;
  count: number;
  late: number;
  eventLoopMax: number;
  eventLoopP99Max: number;
  eventLoopMeanSum: number;
  eventLoopMinMax: number;
  eventLoopP50Max: number;
  /** Samples whose event-loop figures went into the five above: every one not suspended. */
  eventLoopCount: number;
  suspendedCount: number;
  suspendedMs: number;
  heapUsedLast: number;
  heapUsedMax: number;
  rssLast: number;
  rssMax: number;
  gcCount: number;
  gcTotalPause: number;
  gcMaxPause: number;
  gcKinds: GcSample['kinds'];
  bpEvents: number;
  bpTotalStall: number;
  bpMaxStall: number;
  /** Hotspot stats by (cut) site, at most MAX_TRACKED_SITES entries. */
  bpSites: Map<string, SiteStats>;
  dropped: AgentLossCounters;
  errorCount: number;
  errors: WindowError[];
};

function saturatingAdd(a: number, b: number): number {
  return a > Number.MAX_SAFE_INTEGER - b ? Number.MAX_SAFE_INTEGER : a + b;
}

export function windowStartOf(timestamp: number, windowMs: number): number {
  return Math.floor(timestamp / windowMs) * windowMs;
}

export function openWindow(start: number): WindowAccumulator {
  return {
    start,
    count: 0,
    late: 0,
    eventLoopMax: 0,
    eventLoopP99Max: 0,
    eventLoopMeanSum: 0,
    eventLoopMinMax: 0,
    eventLoopP50Max: 0,
    eventLoopCount: 0,
    suspendedCount: 0,
    suspendedMs: 0,
    heapUsedLast: 0,
    heapUsedMax: 0,
    rssLast: 0,
    rssMax: 0,
    gcCount: 0,
    gcTotalPause: 0,
    gcMaxPause: 0,
    gcKinds: { minor: 0, major: 0, incremental: 0, weakcb: 0 },
    bpEvents: 0,
    bpTotalStall: 0,
    bpMaxStall: 0,
    bpSites: new Map(),
    dropped: { samples: 0, spans: 0 },
    errorCount: 0,
    errors: [],
  };
}

/** An error line as a window lists it: every field but `type` and `pid`, plus its signature. */
export function windowErrorOf(record: ErrorRecord): WindowError {
  const rest: Partial<ErrorRecord> = { ...record };
  delete rest.type;
  delete rest.pid;
  const { signature, flags } = errorSignature(record);
  return {
    ...(rest as Omit<ErrorRecord, 'type' | 'pid'>),
    signature,
    ...(flags.length === 0 ? {} : { signatureFlags: flags }),
  };
}

/**
 * Count one error line in the open window and list it while fewer than MAX_WINDOW_ERRORS are listed.
 * The record is the guard's fresh, bounded copy (`parseErrorRecord`).
 */
export function addError(acc: WindowAccumulator, record: ErrorRecord): void {
  acc.errorCount = saturatingAdd(acc.errorCount, 1);
  if (acc.errors.length < MAX_WINDOW_ERRORS) {
    acc.errors.push(windowErrorOf(record));
  }
}

/**
 * `site` cut to MAX_HOTSPOT_SITE_LENGTH. A cut is copied through a Buffer: V8 may keep a plain
 * `slice` as a view of the whole parsed string, which a long-lived window would then retain.
 */
function cutSite(site: string): string {
  if (site.length <= MAX_HOTSPOT_SITE_LENGTH) {
    return site;
  }
  return Buffer.from(site.slice(0, MAX_HOTSPOT_SITE_LENGTH), 'utf16le').toString('utf16le');
}

/** Merge a sample's hotspots by site. A value that is not an array, or a malformed entry, is skipped. */
function addHotspots(sites: Map<string, SiteStats>, hotspots: unknown): void {
  if (!Array.isArray(hotspots)) {
    return;
  }
  for (const entry of hotspots as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const { site, events, totalStall, maxStall } = entry as Record<string, unknown>;
    if (
      typeof site !== 'string' ||
      typeof events !== 'number' ||
      typeof totalStall !== 'number' ||
      typeof maxStall !== 'number'
    ) {
      continue;
    }
    const key = cutSite(site);
    let stats = sites.get(key);
    if (stats === undefined) {
      if (sites.size >= MAX_TRACKED_SITES) {
        continue;
      }
      stats = { events: 0, totalStall: 0, maxStall: 0 };
      sites.set(key, stats);
    }
    stats.events = saturatingAdd(stats.events, truncToNonNegativeInt(events));
    stats.totalStall = saturatingAdd(stats.totalStall, truncToNonNegativeInt(totalStall));
    stats.maxStall = Math.max(stats.maxStall, truncToNonNegativeInt(maxStall));
  }
}

function counter(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Add a sample's GC counts by kind. A value that is not an object adds nothing. */
function addGcKinds(total: GcSample['kinds'], kinds: unknown): void {
  if (typeof kinds !== 'object' || kinds === null) {
    return;
  }
  const raw = kinds as Record<string, unknown>;
  for (const kind of GC_KINDS) {
    total[kind] = saturatingAdd(total[kind], counter(raw[kind]));
  }
}

/**
 * A sample's drop counters; a missing or malformed counter is 0. `errors` (handled errors over the
 * agent's cap) is kept only when above 0, as the agent writes it.
 */
function droppedOf(value: unknown): AgentLossCounters {
  if (typeof value !== 'object' || value === null) {
    return { samples: 0, spans: 0 };
  }
  const { samples, spans, errors } = value as Record<string, unknown>;
  const dropped: AgentLossCounters = { samples: counter(samples), spans: counter(spans) };
  const handled = counter(errors);
  if (handled > 0) {
    dropped.errors = handled;
  }
  return dropped;
}

/** The top MAX_WINDOW_HOTSPOTS sites by totalStall, then events, then site. */
function topHotspots(sites: Map<string, SiteStats>): BackpressureHotspot[] {
  return [...sites.entries()]
    .map(([site, stats]) => ({ site, ...stats }))
    .sort(
      (a, b) =>
        b.totalStall - a.totalStall ||
        b.events - a.events ||
        (a.site < b.site ? -1 : a.site > b.site ? 1 : 0),
    )
    .slice(0, MAX_WINDOW_HOTSPOTS);
}

export function addSample(acc: WindowAccumulator, sample: AgentSample): void {
  const heapUsed = truncToNonNegativeInt(sample.memory.heapUsed);
  const rss = truncToNonNegativeInt(sample.memory.rss);
  acc.count = saturatingAdd(acc.count, 1);
  // A resumed sample's event-loop figures measure the stop, not the loop: count it, skip them.
  // Typed as the agent writes it, but the line is untrusted input: read it as unknown.
  const suspendedMs = counter((sample as { suspendedMs?: unknown }).suspendedMs);
  if (suspendedMs > 0) {
    acc.suspendedCount = saturatingAdd(acc.suspendedCount, 1);
    acc.suspendedMs = saturatingAdd(acc.suspendedMs, suspendedMs);
  } else {
    acc.eventLoopCount = saturatingAdd(acc.eventLoopCount, 1);
    acc.eventLoopMax = Math.max(acc.eventLoopMax, truncToNonNegativeInt(sample.eventLoop.max));
    acc.eventLoopP99Max = Math.max(
      acc.eventLoopP99Max,
      truncToNonNegativeInt(sample.eventLoop.p99),
    );
    acc.eventLoopMeanSum = saturatingAdd(
      acc.eventLoopMeanSum,
      truncToNonNegativeInt(sample.eventLoop.mean),
    );
    // The record guard does not check these two: `counter` reads a missing or malformed one as 0.
    acc.eventLoopMinMax = Math.max(acc.eventLoopMinMax, counter(sample.eventLoop.min));
    acc.eventLoopP50Max = Math.max(acc.eventLoopP50Max, counter(sample.eventLoop.p50));
  }
  acc.heapUsedLast = heapUsed;
  acc.heapUsedMax = Math.max(acc.heapUsedMax, heapUsed);
  acc.rssLast = rss;
  acc.rssMax = Math.max(acc.rssMax, rss);
  acc.gcCount = saturatingAdd(acc.gcCount, truncToNonNegativeInt(sample.gc.count));
  acc.gcTotalPause = saturatingAdd(acc.gcTotalPause, truncToNonNegativeInt(sample.gc.totalPause));
  acc.gcMaxPause = Math.max(acc.gcMaxPause, truncToNonNegativeInt(sample.gc.maxPause));
  addGcKinds(acc.gcKinds, sample.gc.kinds);
  acc.bpEvents = saturatingAdd(acc.bpEvents, truncToNonNegativeInt(sample.backpressure.events));
  acc.bpTotalStall = saturatingAdd(
    acc.bpTotalStall,
    truncToNonNegativeInt(sample.backpressure.totalStall),
  );
  acc.bpMaxStall = Math.max(acc.bpMaxStall, truncToNonNegativeInt(sample.backpressure.maxStall));
  // Typed as the agent writes it, but the line is untrusted input: read it as unknown.
  const hotspots: unknown = sample.backpressure.hotspots;
  addHotspots(acc.bpSites, hotspots);
  // Older agents write no `dropped`; the agent writes it on its sample lines, not on AgentSample.
  acc.dropped = droppedOf((sample as { dropped?: unknown }).dropped);
}

export function closeWindow(acc: WindowAccumulator, windowMs: number): AggregatedWindow {
  return {
    start: acc.start,
    end: acc.start + windowMs,
    count: acc.count,
    late: acc.late,
    eventLoop: {
      max: acc.eventLoopMax,
      p99: acc.eventLoopP99Max,
      mean: acc.eventLoopCount === 0 ? 0 : Math.floor(acc.eventLoopMeanSum / acc.eventLoopCount),
      min: acc.eventLoopMinMax,
      p50: acc.eventLoopP50Max,
    },
    memory: {
      heapUsedLast: acc.heapUsedLast,
      heapUsedMax: acc.heapUsedMax,
      rssLast: acc.rssLast,
      rssMax: acc.rssMax,
    },
    gc: {
      count: acc.gcCount,
      totalPause: acc.gcTotalPause,
      maxPause: acc.gcMaxPause,
      kinds: acc.gcKinds,
    },
    backpressure: {
      events: acc.bpEvents,
      totalStall: acc.bpTotalStall,
      maxStall: acc.bpMaxStall,
      hotspots: topHotspots(acc.bpSites),
    },
    dropped: acc.dropped,
    ...(acc.errorCount === 0 ? {} : { errors: { count: acc.errorCount, items: acc.errors } }),
    ...(acc.suspendedCount === 0
      ? {}
      : { suspended: { count: acc.suspendedCount, totalMs: acc.suspendedMs } }),
  };
}
