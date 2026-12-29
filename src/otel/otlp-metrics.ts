import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { AggregatedWindow } from '../collector/index.js';
import {
  AGGREGATION_TEMPORALITY_DELTA,
  type OtlpKeyValue,
  type OtlpMetric,
  type OtlpMetricsRequest,
  type OtlpNumberDataPoint,
  type OtlpProfile,
} from './otlp-types.js';
import { requireOtlpProfile, revisionAttributes, serviceAttributes } from './otlp-resource.js';

/**
 * The default `service.instance.id`: one random UUID per loaded module, so every `toOtlpMetrics`
 * call and every metrics exporter in a process report the same instance. An ESM and a CJS copy of
 * the module loaded side by side each hold their own value.
 */
export const DEFAULT_SERVICE_INSTANCE_ID: string = randomUUID();

/** Throws a TypeError when `value` is present and is not a non-empty string. */
export function requireServiceInstanceId(value: unknown): void {
  if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
    throw new TypeError('serviceInstanceId must be a non-empty string');
  }
}

/** Versions 4, 5, 7 and 8 only: versions 1 and 6 can hold the machine's MAC address. */
const SENDABLE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[4578][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * An instance id for the `metadata` profile: a `SENDABLE_UUID` as is, and anything else, often a host
 * name or `<host>-<pid>`, as a version 8 UUID (RFC 9562) made from its SHA-256. The same value always
 * gives the same id, so instances stay apart.
 */
function metadataInstanceId(value: string): string {
  if (SENDABLE_UUID.test(value)) return value;
  const hex = createHash('sha256').update(value).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The OTel semantic-convention resource attributes that tell instances apart. `host.name` and
 * `process.pid` are read on every call, and left out of the `metadata` profile, which sends
 * `serviceInstanceId` through `metadataInstanceId`.
 */
function otlpResourceAttributes(options: {
  serviceInstanceId: string;
  profile: OtlpProfile;
}): OtlpKeyValue[] {
  const metadata = options.profile === 'metadata';
  const instanceId = metadata
    ? metadataInstanceId(options.serviceInstanceId)
    : options.serviceInstanceId;
  return [
    { key: 'service.instance.id', value: { stringValue: instanceId } },
    ...(metadata
      ? []
      : [
          { key: 'host.name', value: { stringValue: hostname() } },
          { key: 'process.pid', value: { intValue: String(process.pid) } },
        ]),
  ];
}

/** Converts epoch milliseconds to an exact epoch-nanosecond decimal string. */
export function msToUnixNano(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) {
    throw new RangeError(`timestamp must be a non-negative safe integer, got ${String(ms)}`);
  }
  return (BigInt(ms) * 1_000_000n).toString();
}

/** Converts a non-negative safe integer to its decimal string (OTLP JSON `asInt`). */
export function toIntString(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`metric value must be a non-negative safe integer, got ${String(value)}`);
  }
  return String(value);
}

type MetricSpec = {
  name: string;
  description: string;
  unit: string;
  /** Undefined when the window does not carry the field: it then gets no data point. */
  read: (window: AggregatedWindow) => number | undefined;
};

const GAUGES: readonly MetricSpec[] = [
  {
    name: 'pharn_node_diagnostics.event_loop.lag.max',
    description: 'Maximum event loop lag in the window',
    unit: 'ns',
    read: (w) => w.eventLoop.max,
  },
  {
    name: 'pharn_node_diagnostics.event_loop.lag.p99',
    description: '99th percentile event loop lag in the window',
    unit: 'ns',
    read: (w) => w.eventLoop.p99,
  },
  {
    name: 'pharn_node_diagnostics.event_loop.lag.mean',
    description: 'Mean event loop lag in the window',
    unit: 'ns',
    read: (w) => w.eventLoop.mean,
  },
  {
    name: 'pharn_node_diagnostics.event_loop.lag.min',
    description: "Largest of the samples' minimum event loop lag in the window",
    unit: 'ns',
    read: (w) => w.eventLoop.min,
  },
  {
    name: 'pharn_node_diagnostics.event_loop.lag.p50',
    description: "Largest of the samples' median event loop lag in the window",
    unit: 'ns',
    read: (w) => w.eventLoop.p50,
  },
  {
    name: 'pharn_node_diagnostics.memory.heap_used.last',
    description: 'Heap used at the end of the window',
    unit: 'By',
    read: (w) => w.memory.heapUsedLast,
  },
  {
    name: 'pharn_node_diagnostics.memory.heap_used.max',
    description: 'Maximum heap used in the window',
    unit: 'By',
    read: (w) => w.memory.heapUsedMax,
  },
  {
    name: 'pharn_node_diagnostics.memory.rss.last',
    description: 'Resident set size at the end of the window',
    unit: 'By',
    read: (w) => w.memory.rssLast,
  },
  {
    name: 'pharn_node_diagnostics.memory.rss.max',
    description: 'Maximum resident set size in the window',
    unit: 'By',
    read: (w) => w.memory.rssMax,
  },
  {
    name: 'pharn_node_diagnostics.gc.pause.max',
    description: 'Longest garbage collection pause in the window',
    unit: 'ns',
    read: (w) => w.gc.maxPause,
  },
  {
    name: 'pharn_node_diagnostics.backpressure.stall.max',
    description: 'Longest stream backpressure stall in the window',
    unit: 'ns',
    read: (w) => w.backpressure.maxStall,
  },
];

/** Per-window totals: delta, monotonic sums whose interval is the window. */
const SUMS: readonly MetricSpec[] = [
  {
    name: 'pharn_node_diagnostics.gc.count',
    description: 'Garbage collections in the window',
    unit: '{collection}',
    read: (w) => w.gc.count,
  },
  {
    name: 'pharn_node_diagnostics.gc.kinds.minor',
    description: 'Minor garbage collections in the window',
    unit: '{collection}',
    read: (w) => w.gc.kinds?.minor,
  },
  {
    name: 'pharn_node_diagnostics.gc.kinds.major',
    description: 'Major garbage collections in the window',
    unit: '{collection}',
    read: (w) => w.gc.kinds?.major,
  },
  {
    name: 'pharn_node_diagnostics.gc.kinds.incremental',
    description: 'Incremental garbage collections in the window',
    unit: '{collection}',
    read: (w) => w.gc.kinds?.incremental,
  },
  {
    name: 'pharn_node_diagnostics.gc.kinds.weakcb',
    description: 'Garbage collections processing weak callbacks in the window',
    unit: '{collection}',
    read: (w) => w.gc.kinds?.weakcb,
  },
  {
    name: 'pharn_node_diagnostics.gc.pause.total',
    description: 'Total garbage collection pause time in the window',
    unit: 'ns',
    read: (w) => w.gc.totalPause,
  },
  {
    name: 'pharn_node_diagnostics.backpressure.events',
    description: 'Stream backpressure stalls in the window',
    unit: '{event}',
    read: (w) => w.backpressure.events,
  },
  {
    name: 'pharn_node_diagnostics.backpressure.stall.total',
    description: 'Total stream backpressure stall time in the window',
    unit: 'ns',
    read: (w) => w.backpressure.totalStall,
  },
  {
    name: 'pharn_node_diagnostics.window.samples',
    description: 'Agent samples aggregated into the window',
    unit: '{sample}',
    read: (w) => w.count,
  },
  {
    name: 'pharn_node_diagnostics.window.late_samples',
    description: 'Agent samples that arrived after their window had closed',
    unit: '{sample}',
    read: (w) => w.late,
  },
];

/**
 * Converts aggregated windows to an OTLP/HTTP JSON metrics request. Pure and synchronous; the
 * result contains only plain objects, arrays and strings. Maxima, last values and the mean are
 * exported as gauges, per-window totals as delta sums. A window that lacks a field (one restored
 * from a file written by 0.4.x or earlier) gets no data point for it, and a metric without any data
 * point is left out. The resource carries `service.name`, `service.version` when `serviceVersion`
 * is given, `service.instance.id` (a per-process UUID unless `serviceInstanceId` is given),
 * `host.name`, `process.pid`, and `vcs.ref.head.revision` when every window carries the same
 * `commit`. With `profile: 'metadata'` it carries no `host.name` and no `process.pid`, a
 * `serviceInstanceId` that is not a UUID of version 4, 5, 7 or 8 as a UUID made from its SHA-256,
 * no `commit` that is not one, and no `serviceVersion` that looks like a random token and is not a
 * commit; this function reads no environment variable, so nothing forces the profile here. Throws a
 * TypeError for an empty or non-string `serviceInstanceId` or an unknown `profile`.
 */
export function toOtlpMetrics(
  windows: AggregatedWindow | readonly AggregatedWindow[],
  options: {
    serviceName?: string;
    serviceVersion?: string | undefined;
    serviceInstanceId?: string;
    profile?: OtlpProfile;
  } = {},
): OtlpMetricsRequest {
  requireServiceInstanceId(options.serviceInstanceId);
  const profile = requireOtlpProfile(options.profile);
  const list: readonly AggregatedWindow[] = Array.isArray(windows)
    ? (windows as readonly AggregatedWindow[])
    : [windows as AggregatedWindow];

  const gauges: OtlpMetric[] = GAUGES.map((spec) => ({
    name: spec.name,
    description: spec.description,
    unit: spec.unit,
    gauge: {
      dataPoints: list.flatMap((window): OtlpNumberDataPoint[] => {
        const value = spec.read(window);
        return value === undefined
          ? []
          : [{ timeUnixNano: msToUnixNano(window.end), asInt: toIntString(value) }];
      }),
    },
  }));

  const sums: OtlpMetric[] = SUMS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    unit: spec.unit,
    sum: {
      dataPoints: list.flatMap((window): OtlpNumberDataPoint[] => {
        const value = spec.read(window);
        return value === undefined
          ? []
          : [
              {
                startTimeUnixNano: msToUnixNano(window.start),
                timeUnixNano: msToUnixNano(window.end),
                asInt: toIntString(value),
              },
            ];
      }),
      aggregationTemporality: AGGREGATION_TEMPORALITY_DELTA,
      isMonotonic: true,
    },
  }));

  const metrics = [...gauges, ...sums].filter(
    (metric) => ('gauge' in metric ? metric.gauge : metric.sum).dataPoints.length > 0,
  );

  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            ...serviceAttributes(options, profile),
            ...otlpResourceAttributes({
              serviceInstanceId: options.serviceInstanceId ?? DEFAULT_SERVICE_INSTANCE_ID,
              profile,
            }),
            ...revisionAttributes(list, profile),
          ],
        },
        scopeMetrics: [{ scope: { name: 'pharn-node-diagnostics' }, metrics }],
      },
    ],
  };
}
