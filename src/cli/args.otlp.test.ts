import { describe, expect, it } from 'vitest';
import { parseServeArgs, UsageError } from './args.js';
import { parseOtlpHeaders, type OtlpDestination } from './otlp-options.js';
import { USAGE } from './usage.js';

// CORE-1128: where `pharn-node-diagnostics serve` sends OTLP, from its flags and environment. Nothing is sent
// without an endpoint, and no message quotes a value.

function otlp(
  flags: readonly string[] = [],
  env: NodeJS.ProcessEnv = {},
): OtlpDestination | undefined {
  const parsed = parseServeArgs(['serve', ...flags], env);
  if (parsed.kind !== 'serve') throw new Error(`expected a serve command, got ${parsed.kind}`);
  return parsed.options.otlp;
}

function refusal(flags: readonly string[], env: NodeJS.ProcessEnv = {}): string {
  try {
    otlp(flags, env);
  } catch (error) {
    if (error instanceof UsageError) return error.message;
    throw error;
  }
  throw new Error('expected a usage error');
}

describe('pharn-node-diagnostics serve: OTLP is off by default', () => {
  it.each<[string, NodeJS.ProcessEnv]>([
    ['nothing set', {}],
    ['headers alone', { OTEL_EXPORTER_OTLP_HEADERS: 'a=b' }],
    ['an empty variable', { OTEL_EXPORTER_OTLP_ENDPOINT: '' }],
    [
      'the variables for one signal',
      {
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://h:4318/v1/metrics',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://h:4318/v1/traces',
      },
    ],
    [
      'the variables of the link removed in 0.10.0 (CORE-1928)',
      {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: 'test-key',
        PHARN_NODE_DIAGNOSTICS_OBSERVATORY: '1',
        PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL: 'http://[::1]/',
      },
    ],
  ])('with %s', (_what, env) => {
    expect(otlp([], env)).toBeUndefined();
  });
});

describe('pharn-node-diagnostics serve: an OTLP endpoint', () => {
  it('comes from the flag, else from the variable', () => {
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://variable:4318' };
    expect(otlp([], env)).toMatchObject({
      source: 'OTEL_EXPORTER_OTLP_ENDPOINT',
      origin: 'http://variable:4318',
    });
    expect(otlp(['--otlp-endpoint', 'http://flag:4318'], env)).toMatchObject({
      source: '--otlp-endpoint',
      origin: 'http://flag:4318',
    });
  });

  it.each([
    ['http://h:4318', 'http://h:4318/v1/metrics', 'http://h:4318/v1/traces'],
    ['http://h:4318/', 'http://h:4318/v1/metrics', 'http://h:4318/v1/traces'],
    ['https://h/otlp', 'https://h/otlp/v1/metrics', 'https://h/otlp/v1/traces'],
    ['https://h/otlp/', 'https://h/otlp/v1/metrics', 'https://h/otlp/v1/traces'],
    ['https://h/otlp?a=b', 'https://h/otlp/v1/metrics?a=b', 'https://h/otlp/v1/traces?a=b'],
  ])('%s is a base address', (base, metricsUrl, tracesUrl) => {
    expect(otlp(['--otlp-endpoint', base])).toMatchObject({ metricsUrl, tracesUrl });
  });

  it('carries the headers of the variable, also with the address from the flag', () => {
    const env = { OTEL_EXPORTER_OTLP_HEADERS: 'x-auth=Basic%20abc%3D%3D' };
    expect(otlp(['--otlp-endpoint', 'http://h'], env)?.headers).toEqual({
      'x-auth': 'Basic abc==',
    });
  });

  it('is refused when it is empty as a flag', () => {
    expect(refusal(['--otlp-endpoint='])).toBe('--otlp-endpoint must not be empty');
  });

  it.each(['pasted', 'ftp://pasted/', 'http://user:pasted@h/', 'localhost:4318/pasted'])(
    'refuses %s without quoting it',
    (value) => {
      const rule = 'must be an http: or https: URL without a username or password';
      expect(refusal(['--otlp-endpoint', value])).toBe(`--otlp-endpoint ${rule}`);
      expect(refusal([], { OTEL_EXPORTER_OTLP_ENDPOINT: value })).toBe(
        `OTEL_EXPORTER_OTLP_ENDPOINT ${rule}`,
      );
    },
  );
});

describe('pharn-node-diagnostics serve: the option removed in 0.10.0 (CORE-1928)', () => {
  it('--otlp-observatory is an unknown option, with or without an endpoint', () => {
    expect(refusal(['--otlp-observatory'])).toContain("Unknown option '--otlp-observatory'");
    expect(refusal(['--otlp-endpoint', 'http://h', '--otlp-observatory'])).toContain(
      "Unknown option '--otlp-observatory'",
    );
  });
});

describe('parseOtlpHeaders', () => {
  it.each<[string, Record<string, string>]>([
    ['', {}],
    ['a=b,c=d', { a: 'b', c: 'd' }],
    [' a = b , c=d ,', { a: 'b', c: 'd' }],
    ['authorization=Basic%20abc%3D%3D', { authorization: 'Basic abc==' }],
    ['authorization=Basic abc==', { authorization: 'Basic abc==' }],
    ['a=', { a: '' }],
  ])('reads %j', (text, headers) => {
    expect(parseOtlpHeaders(text)).toEqual(headers);
  });

  it.each(['pasted', '=pasted', 'a=pasted%', 'a=b,A=pasted', 'a=b,pasted'])(
    'refuses %j without quoting it',
    (text) => {
      const message =
        'OTEL_EXPORTER_OTLP_HEADERS must be name=value pairs separated by commas, each name once, with percent-encoded values';
      expect(() => parseOtlpHeaders(text)).toThrow(new UsageError(message));
      expect(refusal(['--otlp-endpoint', 'http://h'], { OTEL_EXPORTER_OTLP_HEADERS: text })).toBe(
        message,
      );
    },
  );
});

describe('the help', () => {
  it.each([
    '--otlp-endpoint <url>',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_HEADERS',
    'otlp.sent',
    'otlp.dropped',
    '(OTEL_EXPORTER_OTLP_ENDPOINT=)',
    'also for one given with --otlp-endpoint',
    'accepted whole',
    'paths, the host name and the pid',
  ])('names %s', (name) => {
    expect(USAGE).toContain(name);
  });

  it('names no hosted service, its variables or its counters', () => {
    expect(USAGE).not.toMatch(/pharn\.dev|observatory|DIAGNOSTICS_PHARN_|pharn\.dropped/i);
  });
});
