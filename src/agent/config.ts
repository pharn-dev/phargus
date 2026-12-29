import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { COMMIT_VARIABLE } from './commit.js';

/** Resolved agent configuration. `output` is 'stdout', 'none' (disabled) or an absolute file path. */
export type AgentConfig = Readonly<{
  intervalMs: number;
  output: string;
  /** Size bound of a file `output` in bytes; at the bound it moves to `<file>.1`. 0 = no bound. */
  outputMaxBytes: number;
  queueBound: number;
  enabled: boolean;
  /** Spans kept per sampling interval; 0 switches HTTP tracing off. */
  spanBuffer: number;
  /** Whether error lines carry the error's message. Off by default: a message can hold user data. */
  errorMessages: boolean;
  /**
   * Whether request spans are written while an OpenTelemetry tracer provider is registered in the
   * process. Off by default: OpenTelemetry already traces those requests.
   */
  spansWithOtel: boolean;
  /**
   * Comma-separated names of the hosts whose requests from the app get a `traceparent` header; `*` is
   * every host, and an IPv6 address is in brackets (`[::1]`). Empty by default: no request is changed.
   */
  traceparentHosts: string;
  /**
   * Whether the span of an outgoing request records its host and path (without the query). Off by
   * default: they can name customers and internal services.
   */
  outboundTargets: boolean;
}>;

export type AgentConfigKey = keyof AgentConfig;

export const defaultAgentConfig: AgentConfig = Object.freeze({
  intervalMs: 1000,
  output: 'stdout',
  outputMaxBytes: 67_108_864,
  queueBound: 1024,
  enabled: true,
  spanBuffer: 1024,
  errorMessages: false,
  spansWithOtel: false,
  traceparentHosts: '',
  outboundTargets: false,
});

export type LoadAgentConfigOptions = {
  /**
   * Receives each non-fatal config problem (an unknown PHARN_NODE_DIAGNOSTICS_* variable, which is ignored, or a
   * pharn-node-diagnostics.config.js, which is not read). Defaults to one `[pharn-node-diagnostics] warning: ...` line on stderr.
   */
  onWarning?: (message: string) => void;
};

/** A config problem that names its source (file or variable) and, when known, the key. */
export class PharnNodeDiagnosticsConfigError extends Error {
  readonly source: string;
  readonly key: string | undefined;

  constructor(source: string, key: string | undefined, reason: string, options?: ErrorOptions) {
    super(
      `pharn-node-diagnostics config: ${source}${key === undefined ? '' : `: ${key}`}: ${reason}`,
      options,
    );
    this.name = 'PharnNodeDiagnosticsConfigError';
    this.source = source;
    this.key = key;
  }
}

const JSON_NAME = 'pharn-node-diagnostics.config.json';
const JS_NAME = 'pharn-node-diagnostics.config.js';

/** The variable that pins the one config file to load instead of the working-directory lookup. */
const CONFIG_FILE_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_CONFIG';

const VARIABLES: Readonly<Record<string, AgentConfigKey>> = {
  PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: 'intervalMs',
  PHARN_NODE_DIAGNOSTICS_OUTPUT: 'output',
  PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES: 'outputMaxBytes',
  PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND: 'queueBound',
  PHARN_NODE_DIAGNOSTICS_ENABLED: 'enabled',
  PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER: 'spanBuffer',
  PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES: 'errorMessages',
  PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL: 'spansWithOtel',
  PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS: 'traceparentHosts',
  PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS: 'outboundTargets',
};

const VALID_VARIABLES = [...Object.keys(VARIABLES), CONFIG_FILE_VARIABLE, COMMIT_VARIABLE].join(
  ', ',
);

/**
 * `PHARN_NODE_DIAGNOSTICS_*` names that belong to the `pharn-node-diagnostics serve` CLI, not the agent. A shell or container
 * that runs both sides of the pipe shares one environment, so the agent ignores these silently
 * instead of warning about them. Kept here as plain names: the agent imports nothing from the CLI.
 */
const CLI_VARIABLES: ReadonlySet<string> = new Set([
  'PHARN_NODE_DIAGNOSTICS_TOKEN',
  'PHARN_NODE_DIAGNOSTICS_DEBUG',
  'PHARN_NODE_DIAGNOSTICS_REPO_ROOT',
  'PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR',
  'PHARN_NODE_DIAGNOSTICS_PHARN_KEY',
  'PHARN_NODE_DIAGNOSTICS_PHARN_URL',
  'PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION',
  'PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES',
  'PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL',
  'PHARN_NODE_DIAGNOSTICS_OBSERVATORY',
  'PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL',
]);

/** The keys whose value is a boolean. */
const BOOLEAN_KEYS: ReadonlySet<AgentConfigKey> = new Set([
  'enabled',
  'errorMessages',
  'spansWithOtel',
  'outboundTargets',
]);

/** The inclusive range of each integer key; the other keys are booleans, `output` and `traceparentHosts`. */
const INTEGER_RANGES: Partial<Record<AgentConfigKey, readonly [number, number]>> = {
  intervalMs: [1, 3_600_000],
  queueBound: [1, 1_000_000],
  outputMaxBytes: [0, Number.MAX_SAFE_INTEGER],
  spanBuffer: [0, 65_536],
};

/**
 * One entry of `traceparentHosts`: a host name, an IPv4 address or `*`; empty between commas. An IPv6
 * address in brackets is the other form (`isIpv6Host`).
 */
const TRACEPARENT_HOST = /^(\*|[\w.-]*)$/;

/**
 * Whether `entry` is an IPv6 address as a URL shows it: in brackets, in its shortest form. The app's
 * clients name the address in that form, so another one would match no request.
 */
function isIpv6Host(entry: string): boolean {
  return entry.startsWith('[') && URL.parse(`http://${entry}`)?.hostname === entry.toLowerCase();
}

function isHostList(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value
      .split(',')
      .map((entry) => entry.trim())
      .every((entry) => TRACEPARENT_HOST.test(entry) || isIpv6Host(entry))
  );
}

function describe(value: unknown): string {
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  return typeof value;
}

/** Validate one already-typed value for a known key. Throws PharnNodeDiagnosticsConfigError. */
export function validateConfigValue(source: string, key: AgentConfigKey, value: unknown): void {
  const range = INTEGER_RANGES[key];
  if (range !== undefined) {
    const [min, max] = range;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new PharnNodeDiagnosticsConfigError(
        source,
        key,
        `expected an integer from ${String(min)} to ${String(max)}, got ${describe(value)}`,
      );
    }
  } else if (key === 'traceparentHosts') {
    if (!isHostList(value)) {
      // The value is not repeated: a URL pasted here can hold a password.
      const expected =
        'expected host names separated by commas, or *, without a port or a path; ' +
        'an IPv6 address in brackets, in its shortest form, such as [fd00::7]';
      throw new PharnNodeDiagnosticsConfigError(source, key, expected);
    }
  } else if (
    BOOLEAN_KEYS.has(key) ? typeof value !== 'boolean' : typeof value !== 'string' || value === ''
  ) {
    const expected = BOOLEAN_KEYS.has(key) ? 'a boolean' : 'a non-empty string';
    throw new PharnNodeDiagnosticsConfigError(
      source,
      key,
      `expected ${expected}, got ${describe(value)}`,
    );
  }
}

/** Validate `value` for `key`; a file `output` resolves against `cwd`. */
function checked(source: string, key: AgentConfigKey, value: unknown, cwd: string): unknown {
  validateConfigValue(source, key, value);
  return key === 'output' && value !== 'stdout' && value !== 'none'
    ? path.resolve(cwd, value as string)
    : value;
}

function parseVariable(name: string, key: AgentConfigKey, text: string): unknown {
  if (INTEGER_RANGES[key] !== undefined) {
    if (!/^[0-9]+$/.test(text)) {
      throw new PharnNodeDiagnosticsConfigError(
        name,
        key,
        `expected a non-negative integer, got ${JSON.stringify(text)}`,
      );
    }
    return Number(text);
  }
  if (!BOOLEAN_KEYS.has(key)) {
    return text;
  }
  if (!['true', '1', 'false', '0'].includes(text)) {
    const reason = `expected true, false, 1 or 0, got ${JSON.stringify(text)}`;
    throw new PharnNodeDiagnosticsConfigError(name, key, reason);
  }
  return text === 'true' || text === '1';
}

/**
 * Map PHARN_NODE_DIAGNOSTICS_* variables to config keys. Other variables, the CLI's own (`CLI_VARIABLES`), the
 * config-file pin `PHARN_NODE_DIAGNOSTICS_CONFIG` and `PHARN_NODE_DIAGNOSTICS_COMMIT` (read once at start, see commit.ts), are
 * ignored. An unknown PHARN_NODE_DIAGNOSTICS_ name is reported once through `warn`, with the
 * valid names, and ignored; an invalid value throws.
 */
export function readConfigEnv(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  warn: (message: string) => void,
): Partial<AgentConfig> {
  const result: Record<string, unknown> = {};
  for (const [name, text] of Object.entries(env)) {
    if (
      !name.startsWith('PHARN_NODE_DIAGNOSTICS_') ||
      text === undefined ||
      CLI_VARIABLES.has(name) ||
      name === CONFIG_FILE_VARIABLE ||
      name === COMMIT_VARIABLE
    ) {
      continue;
    }
    const key = Object.hasOwn(VARIABLES, name) ? VARIABLES[name] : undefined;
    if (key === undefined) {
      warn(`ignoring unknown environment variable ${name}; valid names: ${VALID_VARIABLES}`);
      continue;
    }
    result[key] = checked(name, key, parseVariable(name, key, text), cwd);
  }
  return result;
}

/**
 * Read, parse and validate the config file: the `.json` file `pinned` (PHARN_NODE_DIAGNOSTICS_CONFIG) names,
 * resolved against `cwd`, or else pharn-node-diagnostics.config.json in `cwd` (no parent search; absent -> {}).
 * A pin never falls back to `cwd`: an empty value, another extension, a missing file and a
 * non-file all throw. A pharn-node-diagnostics.config.js in `cwd` is never read, only warned about.
 */
async function readConfigFile(
  cwd: string,
  pinned: string | undefined,
  warn: (message: string) => void,
): Promise<Partial<AgentConfig>> {
  if (pinned === '') {
    throw new PharnNodeDiagnosticsConfigError(
      CONFIG_FILE_VARIABLE,
      undefined,
      'is set but empty; unset it to use the working directory lookup',
    );
  }
  if (pinned === undefined && (await stat(path.join(cwd, JS_NAME)).catch(() => false))) {
    warn(`${JS_NAME} is no longer read; move its settings to ${JSON_NAME}`);
  }
  const file = path.resolve(cwd, pinned ?? JSON_NAME);
  const source = pinned === undefined ? JSON_NAME : `${CONFIG_FILE_VARIABLE} (${file})`;
  const extension = path.extname(file);
  if (extension !== '.json') {
    throw new PharnNodeDiagnosticsConfigError(
      source,
      undefined,
      `unsupported extension ${JSON.stringify(extension)}; use .json`,
    );
  }
  // One handle for the check and the read, so the file cannot change between them.
  const handle = await open(file, 'r').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new PharnNodeDiagnosticsConfigError(source, undefined, 'cannot be accessed', {
        cause: error,
      });
    }
    if (pinned !== undefined) {
      throw new PharnNodeDiagnosticsConfigError(source, undefined, 'file does not exist', {
        cause: error,
      });
    }
  });
  if (handle === undefined) {
    return {};
  }
  let raw: unknown;
  try {
    if (!(await handle.stat()).isFile()) {
      throw new PharnNodeDiagnosticsConfigError(source, undefined, 'not a regular file');
    }
    raw = JSON.parse(await handle.readFile('utf8')) as unknown;
  } catch (error) {
    if (error instanceof PharnNodeDiagnosticsConfigError) {
      throw error;
    }
    const reason = error instanceof SyntaxError ? 'not valid JSON' : 'cannot be read';
    throw new PharnNodeDiagnosticsConfigError(source, undefined, reason, { cause: error });
  } finally {
    await handle.close();
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new PharnNodeDiagnosticsConfigError(source, undefined, 'must contain a plain object');
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(defaultAgentConfig, key)) {
      throw new PharnNodeDiagnosticsConfigError(source, key, 'unknown key');
    }
    result[key] = checked(source, key as AgentConfigKey, value, cwd);
  }
  return result;
}

function warnOnStderr(message: string): void {
  try {
    process.stderr.write(
      `[pharn-node-diagnostics] warning: ${message.replace(/\s+/g, ' ').trim()}\n`,
    );
  } catch {
    // A warning must never throw into the caller; stderr is the only channel.
  }
}

/**
 * Resolve the agent config: defaults, then the config file, then PHARN_NODE_DIAGNOSTICS_* env. The file is the one
 * `PHARN_NODE_DIAGNOSTICS_CONFIG` names when that variable is set (the working directory is then not searched),
 * otherwise pharn-node-diagnostics.config.json in `cwd`.
 */
export async function loadAgentConfig(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  options: LoadAgentConfigOptions = {},
): Promise<AgentConfig> {
  const warn = options.onWarning ?? warnOnStderr;
  const fromEnv = readConfigEnv(env, cwd, warn);
  const fromFile = await readConfigFile(cwd, env[CONFIG_FILE_VARIABLE], warn);
  return Object.freeze({ ...defaultAgentConfig, ...fromFile, ...fromEnv });
}
