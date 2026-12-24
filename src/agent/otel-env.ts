// The OpenTelemetry variables that name the service. The list is parsed as the OpenTelemetry JS SDK
// parses it, so both read the same values in one deploy. Only the attributes below are returned: an
// environment name (`deployment.environment.name`) never leaves this file
// (docs/decisions/0001-PHARN-DEV-LINK.md).

export const OTEL_SERVICE_NAME_VARIABLE = 'OTEL_SERVICE_NAME';
export const OTEL_RESOURCE_VARIABLE = 'OTEL_RESOURCE_ATTRIBUTES';
/** The JS SDK's limit for a key or a value, after decoding. */
const MAX_LENGTH = 255;

export type OtelEnv = {
  serviceName: string | undefined;
  serviceVersion: string | undefined;
  revision: string | undefined;
  /** Why the whole list was discarded, without quoting it. */
  problem: string | undefined;
};

/** Throws on the first bad pair: the specification discards the whole list then. */
function parseAttributes(text: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const pair of text.split(',')) {
    if (pair.trim() === '') continue;
    const parts = pair.split('=').map((part) => decodeURIComponent(part.trim()));
    const [key = '', value = ''] = parts;
    if (parts.length !== 2 || key === '' || key.length > MAX_LENGTH || value.length > MAX_LENGTH) {
      throw new Error('not a key=value pair');
    }
    attributes.set(key, value);
  }
  return attributes;
}

/** Never throws. An empty variable or value is the same as none. */
export function readOtelEnv(env: Readonly<Record<string, string | undefined>>): OtelEnv {
  let attributes = new Map<string, string>();
  let problem: string | undefined;
  try {
    attributes = parseAttributes(env[OTEL_RESOURCE_VARIABLE] ?? '');
  } catch {
    problem = `ignoring ${OTEL_RESOURCE_VARIABLE}: expected key=value pairs separated by commas, percent-encoded, at most ${String(MAX_LENGTH)} characters each; nothing in it is used`;
  }
  return {
    serviceName:
      env[OTEL_SERVICE_NAME_VARIABLE]?.trim() || attributes.get('service.name') || undefined,
    serviceVersion: attributes.get('service.version') || undefined,
    revision:
      attributes.get('vcs.ref.head.revision') ||
      attributes.get('vcs.repository.ref.revision') || // the deprecated name
      undefined,
    problem,
  };
}
