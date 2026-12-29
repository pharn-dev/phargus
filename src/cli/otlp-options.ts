import { UsageError } from './usage-error.js';

const ENDPOINT_FLAG = '--otlp-endpoint';
const ENDPOINT_VARIABLE = 'OTEL_EXPORTER_OTLP_ENDPOINT';
const HEADERS_VARIABLE = 'OTEL_EXPORTER_OTLP_HEADERS';

/** The one place `pharn-node-diagnostics serve` sends OTLP to. */
export type OtlpDestination = {
  /** The flag or variable that chose it. */
  source: string;
  /** Scheme, host and port: the only part of the address ever printed. */
  origin: string;
  metricsUrl: string;
  tracesUrl: string;
  /** Request headers. The values may be credentials and are never printed. */
  headers: Readonly<Record<string, string>>;
};

function parseUrl(text: string): URL | undefined {
  try {
    const url = new URL(text);
    return url.username === '' && url.password === '' ? url : undefined;
  } catch {
    // Not a URL: the caller's usage error names the setting, never its value.
    return undefined;
  }
}

function signalUrl(base: URL, signal: 'metrics' | 'traces'): string {
  const url = new URL(base);
  url.pathname += `${url.pathname.endsWith('/') ? '' : '/'}v1/${signal}`;
  return url.href;
}

/**
 * Parses `OTEL_EXPORTER_OTLP_HEADERS`: `name=value` pairs separated by commas, with percent-encoded
 * values. Throws a UsageError that quotes neither a name nor a value, since both can be secrets.
 * Whether a name or value can be sent at all is checked by the exporter.
 */
export function parseOtlpHeaders(text: string): Record<string, string> {
  const refused = new UsageError(
    `${HEADERS_VARIABLE} must be name=value pairs separated by commas, each name once, with percent-encoded values`,
  );
  const headers: [string, string][] = [];
  const seen = new Set<string>();
  for (const part of text.split(',')) {
    const pair = part.trim();
    if (pair === '') continue;
    const equals = pair.indexOf('=');
    const name = pair.slice(0, Math.max(0, equals)).trim();
    if (name === '' || seen.has(name.toLowerCase())) throw refused;
    seen.add(name.toLowerCase());
    try {
      headers.push([name, decodeURIComponent(pair.slice(equals + 1).trim())]);
    } catch {
      // The URIError is dropped on purpose: `refused` says what to fix.
      throw refused;
    }
  }
  return Object.fromEntries(headers);
}

/**
 * Where `pharn-node-diagnostics serve` sends OTLP, or undefined (nowhere) without an endpoint: `flag` is
 * `--otlp-endpoint`, which wins over `OTEL_EXPORTER_OTLP_ENDPOINT`. The headers in
 * `OTEL_EXPORTER_OTLP_HEADERS` go to the endpoint, also to one from the flag. The variables for one
 * signal (`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` and `…_TRACES_ENDPOINT`) are not read. Throws a
 * UsageError that names the setting, never its value.
 */
export function resolveOtlpDestination(
  flag: string | undefined,
  env: NodeJS.ProcessEnv,
): OtlpDestination | undefined {
  if (flag === '') {
    throw new UsageError(`${ENDPOINT_FLAG} must not be empty`);
  }
  // An empty variable counts as unset.
  const endpoint = flag ?? (env[ENDPOINT_VARIABLE] || undefined);
  if (endpoint === undefined) {
    return undefined;
  }
  const source = flag === undefined ? ENDPOINT_VARIABLE : ENDPOINT_FLAG;
  const base = parseUrl(endpoint);
  if (base === undefined || (base.protocol !== 'http:' && base.protocol !== 'https:')) {
    throw new UsageError(`${source} must be an http: or https: URL without a username or password`);
  }
  return {
    source,
    origin: base.origin,
    metricsUrl: signalUrl(base, 'metrics'),
    tracesUrl: signalUrl(base, 'traces'),
    headers: parseOtlpHeaders(env[HEADERS_VARIABLE] ?? ''),
  };
}
