import type { AggregatedWindow } from '../../collector/index.js';

/** The figures the cards show for a picked range of windows. Units as in `AggregatedWindow`. */
export type RangeSummary = {
  readonly windows: number;
  readonly start: number;
  readonly end: number;
  readonly eventLoop: Omit<AggregatedWindow['eventLoop'], 'mean'>;
  readonly memory: AggregatedWindow['memory'];
  readonly gc: AggregatedWindow['gc'];
  readonly backpressure: AggregatedWindow['backpressure'];
};

/**
 * One summary of the given windows (at least one, oldest first). `p99` is the highest window p99:
 * windows keep no samples, so a true percentile of the range cannot be computed. Hotspots are
 * merged by site from each window's own top list. `gc.kinds` adds up the windows that carry it and is
 * absent when none does. The input is not changed.
 *
 * The dashboard client embeds this function through `Function.prototype.toString()`, so it must stay
 * self-contained: nothing refers to a module-level binding, and the body holds no backtick and no
 * dollar-brace sequence.
 */
export function summarizeRange(windows: readonly AggregatedWindow[]): RangeSummary {
  const last = windows[windows.length - 1];
  if (last === undefined) {
    throw new RangeError('a range needs at least one window');
  }
  let start = last.start;
  let end = last.end;
  const eventLoop = { max: 0, p99: 0 };
  const memory = {
    heapUsedLast: last.memory.heapUsedLast,
    heapUsedMax: 0,
    rssLast: last.memory.rssLast,
    rssMax: 0,
  };
  const gc: AggregatedWindow['gc'] = { count: 0, totalPause: 0, maxPause: 0 };
  const stalls = { events: 0, totalStall: 0, maxStall: 0 };
  const sites = new Map<string, AggregatedWindow['backpressure']['hotspots'][number]>();
  for (const w of windows) {
    start = Math.min(start, w.start);
    end = Math.max(end, w.end);
    eventLoop.max = Math.max(eventLoop.max, w.eventLoop.max);
    eventLoop.p99 = Math.max(eventLoop.p99, w.eventLoop.p99);
    memory.heapUsedMax = Math.max(memory.heapUsedMax, w.memory.heapUsedMax);
    memory.rssMax = Math.max(memory.rssMax, w.memory.rssMax);
    gc.count += w.gc.count;
    gc.totalPause += w.gc.totalPause;
    gc.maxPause = Math.max(gc.maxPause, w.gc.maxPause);
    const { kinds } = w.gc;
    if (kinds !== undefined) {
      gc.kinds ??= { minor: 0, major: 0, incremental: 0, weakcb: 0 };
      gc.kinds.minor += kinds.minor;
      gc.kinds.major += kinds.major;
      gc.kinds.incremental += kinds.incremental;
      gc.kinds.weakcb += kinds.weakcb;
    }
    stalls.events += w.backpressure.events;
    stalls.totalStall += w.backpressure.totalStall;
    stalls.maxStall = Math.max(stalls.maxStall, w.backpressure.maxStall);
    for (const h of w.backpressure.hotspots) {
      const merged = sites.get(h.site);
      if (merged === undefined) {
        sites.set(h.site, {
          site: h.site,
          events: h.events,
          totalStall: h.totalStall,
          maxStall: h.maxStall,
        });
      } else {
        merged.events += h.events;
        merged.totalStall += h.totalStall;
        merged.maxStall = Math.max(merged.maxStall, h.maxStall);
      }
    }
  }
  const hotspots = Array.from(sites.values())
    .sort((a, b) => b.totalStall - a.totalStall || b.events - a.events)
    .slice(0, 5);
  return {
    windows: windows.length,
    start,
    end,
    eventLoop,
    memory,
    gc,
    backpressure: {
      events: stalls.events,
      totalStall: stalls.totalStall,
      maxStall: stalls.maxStall,
      hotspots,
    },
  };
}
