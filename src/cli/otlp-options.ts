import { DEFAULT_PHARN_URL } from '../pharn/index.js';
import { isHttpsOrLoopback } from '../shared/https-or-loopback.js';
import { PHARN_KEY_VARIABLE } from '../shared/pharn-key.js';
import { isSameEndpoint } from '../shared/same-endpoint.js';
import { UsageError } from './usage-error.js';

/**
 * Base address of pharn.dev's OTLP intake; `v1/metrics` and `v1/traces` are added to it. Provisional
 * until that intake exists (decision 0003): this constant is the only place in `src` that holds it.
 */
export const DEFAULT_OBSERVATORY_URL = 'https://pharn.dev/api/v1/otlp';

const ENDPOINT_FLAG = '--otlp-endpoint';
const ENDPOINT_VARIABLE = 'OTEL_EXPORTER_OTLP_ENDPOINT';
const HEADERS_VARIABLE = 'OTEL_EXPORTER_OTLP_HEADERS';
const OBSERVATORY_FLAG = '--otlp-observatory';
const OBSERVATORY_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_OBSERVATORY';
const OBSERVATORY_URL_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL';
const MESSAGES_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES';
const CONTENT_URL_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL';
const PHARN_URL_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_PHARN_URL';

/** The one place `pharn-node-diagnostics serve` sends OTLP to. */
export type OtlpDestination = {
  /** A backend the operator named, or the pharn.dev observatory (metadata only, with the key). */
  kind: 'endpoint' | 'observatory';
  /** The flag or variable that chose it. */
  source: string;
  /** Scheme, host and port: the only part of the address ever printed. */
  origin: string;
  metricsUrl: string;
  tracesUrl: string;
  /** Request headers. The values may be credentials and are never printed. */
  headers: Readonly<Record<string, string>>;
  /** The variables that name another backend and are ignored because the observatory is on. */
  overridden: readonly string[];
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

/** True for `1` or `true`, false when unset, empty, `0` or `false`. */
function parseSwitch(name: string, value: string | undefined): boolean {
  if (value === '1' || value === 'true') return true;
  if (value === undefined || value === '' || value === '0' || value === 'false') return false;
  throw new UsageError(`${name} must be 1, true, 0 or false`);
}

/**
 * Where `pharn-node-diagnostics serve` posts redacted error messages (CORE-1136), or undefined (nowhere) unless
 * `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` is on: an address alone turns nothing on. The switch needs a pharn.dev key
 * and an address, which has no default. It must not be the address error groups go to. Throws a
 * UsageError that names the setting, never its value.
 */
export function resolveContentUrl(env: NodeJS.ProcessEnv): string | undefined {
  if (!parseSwitch(MESSAGES_VARIABLE, env[MESSAGES_VARIABLE])) return undefined;
  if (!env[PHARN_KEY_VARIABLE]) {
    throw new UsageError(`${MESSAGES_VARIABLE} needs a pharn.dev key: set ${PHARN_KEY_VARIABLE}`);
  }
  const url = parseUrl(env[CONTENT_URL_VARIABLE] ?? '');
  if (url === undefined || !isHttpsOrLoopback(url)) {
    throw new UsageError(
      `${MESSAGES_VARIABLE} needs an address: set ${CONTENT_URL_VARIABLE} to an https: URL, or http: to a loopback host, without a username or password`,
    );
  }
  for (const address of [DEFAULT_PHARN_URL, env[PHARN_URL_VARIABLE] ?? '']) {
    // A bad PHARN_NODE_DIAGNOSTICS_PHARN_URL is refused later, by the link itself.
    const errors = parseUrl(address);
    if (errors !== undefined && isSameEndpoint(url, errors)) {
      throw new UsageError(
        `${CONTENT_URL_VARIABLE} must not be the address error groups go to (${PHARN_URL_VARIABLE} or its default)`,
      );
    }
  }
  return url.href;
}

/**
 * Where `pharn-node-diagnostics serve` sends OTLP, or undefined (nowhere) without an endpoint or the observatory
 * opt-in: a pharn.dev key alone turns nothing on. One destination: `--otlp-endpoint` next to the
 * opt-in is refused, before the key is looked for. The opt-in wins over
 * `OTEL_EXPORTER_OTLP_ENDPOINT`, and then neither that address nor `OTEL_EXPORTER_OTLP_HEADERS` is
 * parsed or sent. Without the opt-in those headers go to the endpoint, also to one from the flag. The
 * variables for one signal (`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` and `…_TRACES_ENDPOINT`) are not
 * read. Throws a UsageError that names the setting, never its value.
 */
export function resolveOtlpDestination(
  flags: { endpoint: string | undefined; observatory: boolean },
  env: NodeJS.ProcessEnv,
): OtlpDestination | undefined {
  if (flags.endpoint === '') {
    throw new UsageError(`${ENDPOINT_FLAG} must not be empty`);
  }
  // An empty variable counts as unset.
  const variableEndpoint = env[ENDPOINT_VARIABLE] || undefined;

  if (flags.observatory || parseSwitch(OBSERVATORY_VARIABLE, env[OBSERVATORY_VARIABLE])) {
    const source = flags.observatory ? OBSERVATORY_FLAG : OBSERVATORY_VARIABLE;
    if (flags.endpoint !== undefined) {
      const turnOff = flags.observatory
        ? ''
        : `; set ${OBSERVATORY_VARIABLE}=0 to turn the observatory off for this run`;
      throw new UsageError(
        `${ENDPOINT_FLAG} and ${source} cannot be used together: OTLP goes to one destination${turnOff}`,
      );
    }
    const key = env[PHARN_KEY_VARIABLE];
    if (key === undefined || key === '') {
      throw new UsageError(`${source} needs a pharn.dev key: set ${PHARN_KEY_VARIABLE}`);
    }
    const base = parseUrl(env[OBSERVATORY_URL_VARIABLE] || DEFAULT_OBSERVATORY_URL);
    if (base === undefined || !isHttpsOrLoopback(base)) {
      throw new UsageError(
        `${OBSERVATORY_URL_VARIABLE} must be https:, or http: to a loopback host, without a username or password`,
      );
    }
    return {
      kind: 'observatory',
      source,
      origin: base.origin,
      metricsUrl: signalUrl(base, 'metrics'),
      tracesUrl: signalUrl(base, 'traces'),
      headers: { authorization: `Bearer ${key}` },
      overridden:
        variableEndpoint === undefined
          ? []
          : [ENDPOINT_VARIABLE, ...(env[HEADERS_VARIABLE] ? [HEADERS_VARIABLE] : [])],
    };
  }

  const endpoint = flags.endpoint ?? variableEndpoint;
  if (endpoint === undefined) {
    return undefined;
  }
  const endpointSource = flags.endpoint === undefined ? ENDPOINT_VARIABLE : ENDPOINT_FLAG;
  const base = parseUrl(endpoint);
  if (base === undefined || (base.protocol !== 'http:' && base.protocol !== 'https:')) {
    throw new UsageError(
      `${endpointSource} must be an http: or https: URL without a username or password`,
    );
  }
  return {
    kind: 'endpoint',
    source: endpointSource,
    origin: base.origin,
    metricsUrl: signalUrl(base, 'metrics'),
    tracesUrl: signalUrl(base, 'traces'),
    headers: parseOtlpHeaders(env[HEADERS_VARIABLE] ?? ''),
    overridden: [],
  };
}
