import { describe, expect, it } from 'vitest';
import type { AggregatedWindow } from '../collector/index.js';
import { toOtlpMetrics } from './index.js';

/** A window restored from a file 0.4.x wrote: no `eventLoop.min`, `eventLoop.p50` or `gc.kinds`. */
const older: AggregatedWindow = {
  start: 1700000000000,
  end: 1700000001000,
  count: 10,
  late: 0,
  eventLoop: { max: 5000000, p99: 4000000, mean: 2000000 },
  memory: { heapUsedLast: 1000, heapUsedMax: 2000, rssLast: 3000, rssMax: 4000 },
  gc: { count: 7, totalPause: 900, maxPause: 500 },
  backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
  dropped: { samples: 0, spans: 0 },
};

const newer: AggregatedWindow = {
  ...older,
  start: 1700000001000,
  end: 1700000002000,
  eventLoop: { ...older.eventLoop, min: 0, p50: 1500000 },
  gc: { ...older.gc, kinds: { minor: 4, major: 2, incremental: 1, weakcb: 0 } },
};

// [name, asInt in the newer window]
const GAUGES: [string, string][] = [
  ['pharn_node_diagnostics.event_loop.lag.min', '0'],
  ['pharn_node_diagnostics.event_loop.lag.p50', '1500000'],
];
const SUMS: [string, string][] = [
  ['pharn_node_diagnostics.gc.kinds.minor', '4'],
  ['pharn_node_diagnostics.gc.kinds.major', '2'],
  ['pharn_node_diagnostics.gc.kinds.incremental', '1'],
  ['pharn_node_diagnostics.gc.kinds.weakcb', '0'],
];

function metricsOf(windows: AggregatedWindow | readonly AggregatedWindow[]) {
  return toOtlpMetrics(windows).resourceMetrics[0].scopeMetrics[0].metrics;
}

describe('otel metrics — fields a window does not carry', () => {
  it('leaves out the metrics of the fields an older window lacks, and keeps the others', () => {
    const names = metricsOf(older).map((metric) => metric.name);
    expect(names).toHaveLength(15);
    for (const [name] of [...GAUGES, ...SUMS]) {
      expect(names).not.toContain(name);
    }
  });

  it('gives those metrics one point, the newer window, when a request mixes both', () => {
    const metrics = metricsOf([older, newer]);
    for (const [name, asInt] of GAUGES) {
      expect(metrics.find((metric) => metric.name === name)).toMatchObject({
        gauge: { dataPoints: [{ timeUnixNano: '1700000002000000000', asInt }] },
      });
    }
    for (const [name, asInt] of SUMS) {
      expect(metrics.find((metric) => metric.name === name)).toMatchObject({
        sum: {
          dataPoints: [
            {
              startTimeUnixNano: '1700000001000000000',
              timeUnixNano: '1700000002000000000',
              asInt,
            },
          ],
          aggregationTemporality: 1,
          isMonotonic: true,
        },
      });
    }
    expect(
      metrics.find((metric) => metric.name === 'pharn_node_diagnostics.gc.count'),
    ).toMatchObject({
      sum: { dataPoints: [{ asInt: '7' }, { asInt: '7' }] },
    });
  });
});
