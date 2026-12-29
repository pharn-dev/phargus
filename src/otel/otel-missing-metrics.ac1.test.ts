import { describe, expect, it } from 'vitest';
import type { AggregatedWindow } from '../collector/index.js';

type DataPoint = { startTimeUnixNano?: string; timeUnixNano: string; asInt: string };

type Metric = {
  name: string;
  unit: string;
  gauge?: { dataPoints: DataPoint[] };
  sum?: { dataPoints: DataPoint[]; aggregationTemporality: number; isMonotonic: boolean };
};

type MetricsRequest = {
  resourceMetrics: { scopeMetrics: { metrics: Metric[] }[] }[];
};

type OtelModule = {
  toOtlpMetrics: (windows: AggregatedWindow | readonly AggregatedWindow[]) => MetricsRequest;
};

const window: AggregatedWindow = {
  start: 1700000000000,
  end: 1700000001000,
  count: 10,
  late: 2,
  eventLoop: { max: 5000000, p99: 4000000, mean: 2000000, min: 1000000, p50: 1500000 },
  memory: { heapUsedLast: 1000, heapUsedMax: 2000, rssLast: 3000, rssMax: 4000 },
  gc: {
    count: 3,
    totalPause: 4500000,
    maxPause: 2000000,
    kinds: { minor: 2, major: 1, incremental: 0, weakcb: 0 },
  },
  backpressure: { events: 5, totalStall: 7000000, maxStall: 3000000, hotspots: [] },
  dropped: { samples: 0, spans: 0 },
};

// [name, unit, asInt]
const GAUGES: [string, string, string][] = [
  ['pharn_node_diagnostics.event_loop.lag.max', 'ns', '5000000'],
  ['pharn_node_diagnostics.event_loop.lag.p99', 'ns', '4000000'],
  ['pharn_node_diagnostics.event_loop.lag.mean', 'ns', '2000000'],
  ['pharn_node_diagnostics.event_loop.lag.min', 'ns', '1000000'],
  ['pharn_node_diagnostics.event_loop.lag.p50', 'ns', '1500000'],
  ['pharn_node_diagnostics.memory.heap_used.last', 'By', '1000'],
  ['pharn_node_diagnostics.memory.heap_used.max', 'By', '2000'],
  ['pharn_node_diagnostics.memory.rss.last', 'By', '3000'],
  ['pharn_node_diagnostics.memory.rss.max', 'By', '4000'],
  ['pharn_node_diagnostics.gc.pause.max', 'ns', '2000000'],
  ['pharn_node_diagnostics.backpressure.stall.max', 'ns', '3000000'],
];

const SUMS: [string, string, string][] = [
  ['pharn_node_diagnostics.gc.count', '{collection}', '3'],
  ['pharn_node_diagnostics.gc.kinds.minor', '{collection}', '2'],
  ['pharn_node_diagnostics.gc.kinds.major', '{collection}', '1'],
  ['pharn_node_diagnostics.gc.kinds.incremental', '{collection}', '0'],
  ['pharn_node_diagnostics.gc.kinds.weakcb', '{collection}', '0'],
  ['pharn_node_diagnostics.gc.pause.total', 'ns', '4500000'],
  ['pharn_node_diagnostics.backpressure.events', '{event}', '5'],
  ['pharn_node_diagnostics.backpressure.stall.total', 'ns', '7000000'],
  ['pharn_node_diagnostics.window.samples', '{sample}', '10'],
  ['pharn_node_diagnostics.window.late_samples', '{sample}', '2'],
];

describe('otel missing metrics — AC-1', () => {
  it('AC-1: exports every AggregatedWindow field as twenty-one typed metrics with exact integer values', async () => {
    const otel = (await import('./index.js')) as unknown as OtelModule;
    const result = otel.toOtlpMetrics(window);
    const metrics = result.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
    expect(metrics).toHaveLength(21);

    for (const [name] of [...GAUGES, ...SUMS]) {
      expect(
        metrics.filter((metric) => metric.name === name),
        name,
      ).toHaveLength(1);
    }

    for (const [name, unit, value] of GAUGES) {
      const metric = metrics.find((m) => m.name === name);
      expect(metric?.unit, name).toBe(unit);
      expect(metric?.sum, name).toBeUndefined();
      expect(metric?.gauge?.dataPoints, name).toEqual([
        { timeUnixNano: '1700000001000000000', asInt: value },
      ]);
    }

    for (const [name, unit, value] of SUMS) {
      const metric = metrics.find((m) => m.name === name);
      expect(metric?.unit, name).toBe(unit);
      expect(metric?.gauge, name).toBeUndefined();
      expect(metric?.sum?.aggregationTemporality, name).toBe(1);
      expect(metric?.sum?.isMonotonic, name).toBe(true);
      expect(metric?.sum?.dataPoints, name).toEqual([
        {
          startTimeUnixNano: '1700000000000000000',
          timeUnixNano: '1700000001000000000',
          asInt: value,
        },
      ]);
    }
  });
});
