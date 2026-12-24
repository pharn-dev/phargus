/** OTLP aggregation temporality enum value for delta, emitted as the JSON integer. */
export const AGGREGATION_TEMPORALITY_DELTA = 1;

/** OTLP span kind enum value for SERVER, emitted as the JSON integer. */
export const SPAN_KIND_SERVER = 2;

/** OTLP span kind enum value for CLIENT, emitted as the JSON integer. */
export const SPAN_KIND_CLIENT = 3;

/** OTLP status code enum value for UNSET, emitted as the JSON integer. */
export const STATUS_CODE_UNSET = 0;

/** OTLP status code enum value for ERROR, emitted as the JSON integer. */
export const STATUS_CODE_ERROR = 2;

/**
 * What a request carries. `default`: everything. `metadata`: no request path, host name or pid; a
 * span is named by its method, and by its route template when it has one that does not look private.
 */
export type OtlpProfile = 'default' | 'metadata';

/** An attribute value. OTLP JSON carries 64-bit integers as decimal strings. */
export type OtlpAnyValue = { stringValue: string } | { intValue: string };

export type OtlpKeyValue = { key: string; value: OtlpAnyValue };

export type OtlpNumberDataPoint = {
  startTimeUnixNano?: string;
  timeUnixNano: string;
  asInt: string;
};

export type OtlpGauge = { dataPoints: OtlpNumberDataPoint[] };

export type OtlpSum = {
  dataPoints: OtlpNumberDataPoint[];
  aggregationTemporality: 1;
  isMonotonic: boolean;
};

export type OtlpMetric = { name: string; description: string; unit: string } & (
  { gauge: OtlpGauge } | { sum: OtlpSum }
);

export type OtlpMetricsRequest = {
  resourceMetrics: [
    {
      resource: { attributes: OtlpKeyValue[] };
      scopeMetrics: [{ scope: { name: string }; metrics: OtlpMetric[] }];
    },
  ];
};

export type OtlpStatus = {
  code: typeof STATUS_CODE_UNSET | typeof STATUS_CODE_ERROR;
  message?: string;
};

export type OtlpSpan = {
  traceId: string;
  spanId: string;
  /** Present for a request that continued a W3C `traceparent`, and one sent while serving another. */
  parentSpanId?: string;
  name: string;
  kind: typeof SPAN_KIND_SERVER | typeof SPAN_KIND_CLIENT;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  status: OtlpStatus;
};

export type OtlpTracesRequest = {
  resourceSpans: [
    {
      resource: { attributes: OtlpKeyValue[] };
      scopeSpans: [{ scope: { name: string }; spans: OtlpSpan[] }];
    },
  ];
};
