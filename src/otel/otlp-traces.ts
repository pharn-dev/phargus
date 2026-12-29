import { METHODS } from 'node:http';
import type { SpanRecord } from '../collector/index.js';
import { looksLikeSecret } from '../shared/looks-like-secret.js';
import {
  SPAN_KIND_CLIENT,
  SPAN_KIND_SERVER,
  STATUS_CODE_ERROR,
  STATUS_CODE_UNSET,
  type OtlpKeyValue,
  type OtlpProfile,
  type OtlpSpan,
  type OtlpTracesRequest,
} from './otlp-types.js';
import { requireOtlpProfile, revisionAttributes, serviceAttributes } from './otlp-resource.js';

const SCOPE_NAME = 'pharn-node-diagnostics';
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
  const attributes: OtlpKeyValue[] = [
    { key: 'http.request.method', value: { stringValue: record.method } },
  ];
  // The agent leaves a client span's path and host out unless it is told to record them.
  if (record.kind !== 'client' || record.path !== '') {
    attributes.push({ key: 'url.path', value: { stringValue: record.path } });
  }
  if (record.host !== undefined) {
    attributes.push({ key: 'server.address', value: { stringValue: record.host } });
  }
  return { name: record.name, attributes };
}

/** What a route template never needs to hold. Each pattern is linear on any text. */
const PRIVATE_TEXT = [
  /[\s\p{Cc}]/u, // whitespace or a control character
  /[^\s/](?:@|%40)[\p{L}\p{N}.\\-]+\.\p{L}{2,}/u, // an email address (`\.` in a regular expression)
  /\?[\w.%[\]-]+=/, // a query: `?name=value`
  /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i, // a UUID
  /[0-9]{9}/, // a long number: a phone number, the id in a Telegram bot token
];

/**
 * The route template, or undefined when it may hold more than a pattern: a route can be declared
 * with a secret in it (`app.post('/webhook/' + secret)`), and a span line can be forged. Read a second
 * time without `-` and `_`, which a base64url token holds.
 */
function sendableRoute(route: string | undefined): string | undefined {
  return route === undefined ||
    route === '' ||
    PRIVATE_TEXT.some((pattern) => pattern.test(route)) ||
    looksLikeSecret(route) ||
    looksLikeSecret(route.replace(/[-_]/g, ''))
    ? undefined
    : route;
}

/**
 * The `metadata` profile: never reads `name`, `path` or `host`, which hold the raw request path and
 * the host an outgoing request went to. Span lines
 * can be forged (they share the app's stdout), so a method Node's parser does not know is sent as
 * the semantic conventions say: `_OTHER`, in a span named `HTTP`. A route that is not sendable is
 * treated as no route.
 */
function describeMetadata(record: SpanRecord): Described {
  const known = KNOWN_METHODS.has(record.method);
  const verb = known ? record.method : 'HTTP';
  const route = sendableRoute(record.route);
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
  const isClient = record.kind === 'client';
  // As the semantic conventions say: a 4xx is the caller's error, so only a client span's.
  const isError =
    record.aborted === true ||
    (record.statusCode >= (isClient ? 400 : 500) && record.statusCode <= 599);
  return {
    traceId: record.traceId,
    spanId: record.spanId,
    ...(record.parentSpanId === undefined ? {} : { parentSpanId: record.parentSpanId }),
    name: described.name,
    kind: isClient ? SPAN_KIND_CLIENT : SPAN_KIND_SERVER,
    startTimeUnixNano: start.toString(),
    endTimeUnixNano: end.toString(),
    attributes,
    status: { code: isError ? STATUS_CODE_ERROR : STATUS_CODE_UNSET },
  };
}

/**
 * Converts span records to one OTLP/HTTP JSON traces request: one resource, one scope, one
 * span per record in input order. The resource carries `service.name`, `service.version` when
 * `serviceVersion` is given, and `vcs.ref.head.revision` when every record carries the same
 * `commit`. With `profile: 'metadata'` a span carries no request path, and its route template when
 * it has one that holds no private text (an email address, a query, a token); a `commit` that is not
 * one is left out, and so is a `serviceVersion` that looks like a random token and is not a commit.
 * This function reads no environment variable, so nothing forces the profile here. Pure and
 * synchronous. Throws a RangeError for a record with a malformed id or a non-integer time or
 * status, and a TypeError for an unknown `profile`.
 */
export function toOtlpTraces(
  spans: SpanRecord | readonly SpanRecord[],
  options: {
    serviceName?: string;
    serviceVersion?: string | undefined;
    profile?: OtlpProfile;
  } = {},
): OtlpTracesRequest {
  const profile = requireOtlpProfile(options.profile);
  const records = Array.isArray(spans) ? (spans as readonly SpanRecord[]) : [spans as SpanRecord];
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            ...serviceAttributes(options, profile),
            ...revisionAttributes(records, profile),
          ],
        },
        scopeSpans: [
          { scope: { name: SCOPE_NAME }, spans: records.map((r) => toOtlpSpan(r, profile)) },
        ],
      },
    ],
  };
}
