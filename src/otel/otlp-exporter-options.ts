import { readOtelEnv } from '../agent/otel-env.js';
import { refuseUrlCredentials, resolveRequestHeaders } from '../collector/http-request.js';
import { isPharnHost } from '../shared/pharn-host.js';
import { pharnKeySeen } from '../shared/pharn-key.js';
import { USER_AGENT } from '../shared/sdk.js';
import { requireOtlpProfile } from './otlp-resource.js';
import type { OtlpTarget } from './otlp-transport.js';
import type { OtlpProfile } from './otlp-types.js';

/** Options shared by every OTLP/HTTP JSON exporter (metrics and traces). */
export type OtlpExporterOptions = {
  /** The OTLP/HTTP endpoint. A URL with a username or password is refused: use `headers`. */
  url: string;
  /**
   * Extra request headers, for example `{ authorization: 'Bearer …' }`. Names must be HTTP tokens
   * and values may hold no control characters (tab aside) or characters above U+00FF;
   * `content-type` and `content-encoding` are reserved. A `user-agent` here replaces the exporter's
   * own, `pharn-node-diagnostics/<version> node/<version>`. Values are never put in an error.
   */
  headers?: Record<string, string>;
  /**
   * How request bodies are sent: `'gzip'` (with `content-encoding: gzip`) or `'none'`. Without it,
   * `OTEL_EXPORTER_OTLP_COMPRESSION` decides when it is `gzip` or `none`, and else it is `'gzip'`
   * for an endpoint on pharn.dev and `'none'` for any other.
   */
  compression?: 'gzip' | 'none';
  /**
   * The `service.name` resource attribute. Default: `OTEL_SERVICE_NAME`, else `service.name` in
   * `OTEL_RESOURCE_ATTRIBUTES`, else `pharn-node-diagnostics`, read when the exporter is created.
   */
  serviceName?: string;
  /**
   * What each request carries (default `'default'`). `'metadata'` leaves out the request path, the
   * host name and the pid, and names a span by its method, and by its route template when that does
   * not look private. It is forced, whatever is passed here, for an endpoint on pharn.dev, and for
   * any endpoint once this process has a pharn.dev key: in `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` or
   * `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY`, or passed to `pharn-node-diagnostics/pharn`. That is decided again for
   * each batch, and stays once decided.
   */
  profile?: OtlpProfile;
  timeoutMs?: number;
  /**
   * How long the oldest pending items wait for a full batch before they are sent anyway, in
   * milliseconds. Defaults to 1000.
   */
  flushIntervalMs?: number;
  /** Most items sent in one request. Defaults to 512. */
  maxBatchSize?: number;
  /**
   * Most items held pending behind the request in flight; when full, the OLDEST pending item is
   * dropped, counted and reported. Defaults to 2048.
   */
  maxQueueSize?: number;
  /**
   * How long `close()` waits for pending items before dropping them and aborting the request in
   * flight. Defaults to `timeoutMs`.
   */
  closeTimeoutMs?: number;
  /**
   * Extra attempts for a batch after a 429, 502, 503 or 504, a network error or a timeout. No
   * other status is retried, and a redirect never is. 0 sends each batch once. Defaults to 2. A
   * retry can deliver a batch twice (a timeout, a 502 or a 504 does not say it was not stored).
   */
  retries?: number;
  /**
   * Wait before the first retry in milliseconds, doubled for each later one, with jitter. A
   * `Retry-After` header replaces it; one longer than `timeoutMs` fails the batch at once.
   * Defaults to 1000.
   */
  backoffMs?: number;
  onError?: (error: Error) => void;
};

export type ResolvedOtlpExporterOptions = {
  target: OtlpTarget;
  serviceName: string;
  serviceVersion: string | undefined;
  profile: OtlpProfile;
  flushIntervalMs: number;
  maxBatchSize: number;
  maxQueueSize: number;
  closeTimeoutMs: number;
  retries: number;
  backoffMs: number;
  onError: ((error: Error) => void) | undefined;
};

const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_FLUSH_INTERVAL_MS = 1000;
const DEFAULT_MAX_BATCH_SIZE = 512;
const DEFAULT_MAX_QUEUE_SIZE = 2048;
const DEFAULT_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 1000;
const DEFAULT_SERVICE_NAME = 'pharn-node-diagnostics';

const COMPRESSION_VARIABLE = 'OTEL_EXPORTER_OTLP_COMPRESSION';

function requirePositiveSafeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer, got ${String(value)}`);
  }
}

/** The option, else the variable, else the default for the host. A bad variable is not fatal. */
function resolveCompression(option: unknown, toPharn: boolean): 'gzip' | 'none' {
  if (option === 'gzip' || option === 'none') return option;
  if (option !== undefined) throw new TypeError("compression must be 'gzip' or 'none'");
  const value = process.env[COMPRESSION_VARIABLE]?.toLowerCase();
  if (value === 'gzip' || value === 'none') return value;
  if (value !== undefined && value !== '') {
    process.emitWarning(`${COMPRESSION_VARIABLE} is ignored: it must be 'gzip' or 'none'`);
  }
  return toPharn ? 'gzip' : 'none';
}

/** The caller's headers, with this exporter's `user-agent` when they name none. */
function resolveOtlpHeaders(headers: unknown): Record<string, string> {
  const resolved = resolveRequestHeaders('OTLP exporter', headers);
  // `fetch` joins two names that differ only in case, so both checks ignore it.
  const names = new Set(resolved.map(([name]) => name.toLowerCase()));
  if (names.has('content-encoding')) {
    throw new TypeError(
      'OTLP exporter: header content-encoding is reserved; use the compression option',
    );
  }
  if (!names.has('user-agent')) resolved.push(['user-agent', USER_AGENT]);
  return Object.fromEntries(resolved);
}

/** Validates the options and applies the defaults. Throws a TypeError or RangeError on bad input. */
export function resolveOtlpExporterOptions(
  options: OtlpExporterOptions,
): ResolvedOtlpExporterOptions {
  let parsed: URL;
  try {
    parsed = new URL(options.url);
  } catch (cause) {
    throw new TypeError('url must be a valid http: or https: URL', { cause });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError('url must use the http: or https: protocol');
  }
  refuseUrlCredentials('OTLP exporter', parsed);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  requirePositiveSafeInteger('timeoutMs', timeoutMs);
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  requirePositiveSafeInteger('flushIntervalMs', flushIntervalMs);
  const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  requirePositiveSafeInteger('maxBatchSize', maxBatchSize);
  const maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
  requirePositiveSafeInteger('maxQueueSize', maxQueueSize);
  const closeTimeoutMs = options.closeTimeoutMs ?? timeoutMs;
  if (!Number.isSafeInteger(closeTimeoutMs) || closeTimeoutMs < 0) {
    throw new RangeError(
      `closeTimeoutMs must be a non-negative safe integer, got ${String(closeTimeoutMs)}`,
    );
  }
  const retries = options.retries ?? DEFAULT_RETRIES;
  if (!Number.isSafeInteger(retries) || retries < 0) {
    throw new RangeError(`retries must be a non-negative safe integer, got ${String(retries)}`);
  }
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  if (!Number.isSafeInteger(backoffMs) || backoffMs < 0) {
    throw new RangeError(`backoffMs must be a non-negative safe integer, got ${String(backoffMs)}`);
  }
  const headers = resolveOtlpHeaders(options.headers);
  const otel = readOtelEnv(process.env);
  const serviceName = options.serviceName ?? otel.serviceName ?? DEFAULT_SERVICE_NAME;
  if (typeof serviceName !== 'string' || serviceName.length === 0) {
    throw new TypeError('serviceName must be a non-empty string');
  }
  const profile = requireOtlpProfile(options.profile);
  if (otel.problem !== undefined) process.emitWarning(`OTLP exporter: ${otel.problem}`);
  // pharn.dev takes metadata only (decision 0003). A key decides it whatever the endpoint, since a
  // proxy can stand in front of pharn.dev; the host decides it for a key passed only in `headers`.
  const toPharn = isPharnHost(parsed.hostname);
  const forced = pharnKeySeen() || toPharn;
  const compression = resolveCompression(options.compression, toPharn);
  return {
    target: { url: options.url, origin: parsed.origin, headers, timeoutMs, compression },
    serviceName,
    serviceVersion: otel.serviceVersion,
    profile: forced ? 'metadata' : profile,
    flushIntervalMs,
    maxBatchSize,
    maxQueueSize,
    closeTimeoutMs,
    retries,
    backoffMs,
    onError: options.onError,
  };
}
