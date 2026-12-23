import { METHODS } from 'node:http';
import type { SpanRecord } from '../collector/index.js';
import {
  SPAN_KIND_SERVER,
  STATUS_CODE_ERROR,
  STATUS_CODE_UNSET,
  type OtlpKeyValue,
  type OtlpProfile,
  type OtlpSpan,
  type OtlpTracesRequest,
} from './otlp-types.js';
import { requireOtlpProfile, revisionAttributes } from './otlp-resource.js';

const DEFAULT_SERVICE_NAME = 'phargus';
const SCOPE_NAME = 'phargus';
const NANOS_PER_MS = 1_000_000n;
const KNOWN_METHODS: ReadonlySet<string> = new Set(METHODS);

// Anchored, fixed-length character classes: linear time, no backtracking.
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;

function requireNonNegativeSafeInteger(field: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`span ${field} must be a non-negative safe integer`);
  }
}

/** What a span says about its request: its name, and the attributes that identify it. */
type Described = { name: string; attributes: OtlpKeyValue[] };

function describe(record: SpanRecord): Described {
  return {
    name: record.name,
    attributes: [
      { key: 'http.request.method', value: { stringValue: record.method } },
      { key: 'url.path', value: { stringValue: record.path } },
    ],
  };
}

/**
 * The `metadata` profile: never reads `name` or `path`, which hold the raw request path. Span lines
 * can be forged (they share the app's stdout), so a method Node's parser does not know is sent as
 * the semantic conventions say: `_OTHER`, in a span named `HTTP`.
 */
function describeMetadata(record: SpanRecord): Described {
  const known = KNOWN_METHODS.has(record.method);
  const verb = known ? record.method : 'HTTP';
  const { route } = record;
  return {
    name: route === undefined ? verb : `${verb} ${route}`,
    attributes: [
      { key: 'http.request.method', value: { stringValue: known ? record.method : '_OTHER' } },
      ...(route === undefined ? [] : [{ key: 'http.route', value: { stringValue: route } }]),
    ],
  };
}

/**
 * Ids pass through unchanged. The agent already makes OTLP-sized ids (src/agent/trace-id.ts):
 * traceId is 16 and spanId 8 CSPRNG bytes, hex-encoded, and inbound `traceparent`
 * ids are lowercased, so they are 32 and 16 lowercase hex characters, which is what OTLP JSON
 * wants. A malformed id is rejected, never repaired: the whole conversion throws a RangeError
 * that names the field (never the id value). The exporter turns that into one failed batch
 * reported through `onError`.
 */
function toOtlpSpan(record: SpanRecord, profile: OtlpProfile): OtlpSpan {
  if (!TRACE_ID_PATTERN.test(record.traceId)) {
    throw new RangeError('span traceId must be 32 lowercase hex characters');
  }
  if (!SPAN_ID_PATTERN.test(record.spanId)) {
    throw new RangeError('span spanId must be 16 lowercase hex characters');
  }
  if (record.parentSpanId !== undefined && !SPAN_ID_PATTERN.test(record.parentSpanId)) {
    throw new RangeError('span parentSpanId must be 16 lowercase hex characters');
  }
  requireNonNegativeSafeInteger('startTimeMs', record.startTimeMs);
  requireNonNegativeSafeInteger('durationNs', record.durationNs);
  requireNonNegativeSafeInteger('statusCode', record.statusCode);

  const start = BigInt(record.startTimeMs) * NANOS_PER_MS;
  const end = start + BigInt(record.durationNs);
  const described = profile === 'metadata' ? describeMetadata(record) : describe(record);
  const attributes: OtlpKeyValue[] = [
    ...described.attributes,
    { key: 'http.response.status_code', value: { intValue: String(record.statusCode) } },
  ];
  const isError = record.aborted === true || (record.statusCode >= 500 && record.statusCode <= 599);
  return {
    traceId: record.traceId,
    spanId: record.spanId,
    ...(record.parentSpanId === undefined ? {} : { parentSpanId: record.parentSpanId }),
    name: described.name,
    kind: SPAN_KIND_SERVER,
    startTimeUnixNano: start.toString(),
    endTimeUnixNano: end.toString(),
    attributes,
    status: { code: isError ? STATUS_CODE_ERROR : STATUS_CODE_UNSET },
  };
}

/**
 * Converts span records to one OTLP/HTTP JSON traces request: one resource, one scope, one
 * span per record in input order. The resource carries `service.name`, and
 * `vcs.ref.head.revision` when every record carries the same `commit`. With `profile: 'metadata'` a
 * span carries no request path, and its route template when it has one; this function reads no
 * environment variable, so nothing forces the profile here. Pure and synchronous. Throws a
 * RangeError for a record with a malformed id or a non-integer time or status, and a TypeError for
 * an unknown `profile`.
 */
export function toOtlpTraces(
  spans: SpanRecord | readonly SpanRecord[],
  options: { serviceName?: string; profile?: OtlpProfile } = {},
): OtlpTracesRequest {
  const profile = requireOtlpProfile(options.profile);
  const records = Array.isArray(spans) ? (spans as readonly SpanRecord[]) : [spans as SpanRecord];
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            {
              key: 'service.name',
              value: { stringValue: options.serviceName ?? DEFAULT_SERVICE_NAME },
            },
            ...revisionAttributes(records),
          ],
        },
        scopeSpans: [
          { scope: { name: SCOPE_NAME }, spans: records.map((r) => toOtlpSpan(r, profile)) },
        ],
      },
    ],
  };
}
