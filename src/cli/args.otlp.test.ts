import { describe, expect, it } from 'vitest';
import { isPharnHost } from '../shared/pharn-host.js';
import { parseServeArgs, UsageError } from './args.js';
import { DEFAULT_OBSERVATORY_URL, parseOtlpHeaders, type OtlpDestination } from './otlp-options.js';
import { USAGE } from './usage.js';

// CORE-1128: where `phargus serve` sends OTLP, from its flags and environment. Nothing is sent
// without an endpoint or the observatory opt-in, and no message quotes a value.

const KEY = { PHARGUS_PHARN_KEY: 'test-key' };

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

describe('phargus serve: OTLP is off by default', () => {
  it.each<[string, NodeJS.ProcessEnv]>([
    ['nothing set', {}],
    ['the pharn.dev key alone', KEY],
    ['the key and an observatory address', { ...KEY, PHARGUS_OBSERVATORY_URL: 'http://[::1]/' }],
    ['headers alone', { OTEL_EXPORTER_OTLP_HEADERS: 'a=b' }],
    ['empty variables', { OTEL_EXPORTER_OTLP_ENDPOINT: '', PHARGUS_OBSERVATORY: '' }],
    [
      'the variables for one signal',
      {
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://h:4318/v1/metrics',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://h:4318/v1/traces',
      },
    ],
    ['PHARGUS_OBSERVATORY=0', { ...KEY, PHARGUS_OBSERVATORY: '0' }],
    ['PHARGUS_OBSERVATORY=false', { ...KEY, PHARGUS_OBSERVATORY: 'false' }],
  ])('with %s', (_what, env) => {
    expect(otlp([], env)).toBeUndefined();
  });
});

describe('phargus serve: an OTLP endpoint', () => {
  it('comes from the flag, else from the variable', () => {
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://variable:4318' };
    expect(otlp([], env)).toMatchObject({
      kind: 'endpoint',
      source: 'OTEL_EXPORTER_OTLP_ENDPOINT',
      origin: 'http://variable:4318',
    });
    expect(otlp(['--otlp-endpoint', 'http://flag:4318'], env)).toMatchObject({
      source: '--otlp-endpoint',
      origin: 'http://flag:4318',
      overridden: [],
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

  it('carries the headers of the variable and never the pharn.dev key', () => {
    const env = { ...KEY, OTEL_EXPORTER_OTLP_HEADERS: 'x-auth=Basic%20abc%3D%3D' };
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

describe('phargus serve: the observatory opt-in', () => {
  it('sends to pharn.dev with the key', () => {
    const address = new URL(DEFAULT_OBSERVATORY_URL);
    // The path is provisional (decision 0003); the scheme and the host are not.
    expect(address.protocol).toBe('https:');
    expect(isPharnHost(address.hostname)).toBe(true);
    expect(otlp(['--otlp-observatory'], KEY)).toEqual({
      kind: 'observatory',
      source: '--otlp-observatory',
      origin: address.origin,
      metricsUrl: `${DEFAULT_OBSERVATORY_URL}/v1/metrics`,
      tracesUrl: `${DEFAULT_OBSERVATORY_URL}/v1/traces`,
      headers: { authorization: 'Bearer test-key' },
      overridden: [],
    });
  });

  it.each(['1', 'true'])('is on with PHARGUS_OBSERVATORY=%s', (value) => {
    expect(otlp([], { ...KEY, PHARGUS_OBSERVATORY: value })).toMatchObject({
      kind: 'observatory',
      source: 'PHARGUS_OBSERVATORY',
    });
  });

  it('refuses any other value without quoting it', () => {
    expect(refusal([], { ...KEY, PHARGUS_OBSERVATORY: 'pasted' })).toBe(
      'PHARGUS_OBSERVATORY must be 1, true, 0 or false',
    );
  });

  it('needs the key', () => {
    expect(refusal(['--otlp-observatory'])).toBe(
      '--otlp-observatory needs a pharn.dev key: set PHARGUS_PHARN_KEY',
    );
    expect(refusal([], { PHARGUS_OBSERVATORY: '1', PHARGUS_PHARN_KEY: '' })).toBe(
      'PHARGUS_OBSERVATORY needs a pharn.dev key: set PHARGUS_PHARN_KEY',
    );
  });

  it('takes another https: address, or http: to a loopback host', () => {
    const origin = (url: string): string | undefined =>
      otlp(['--otlp-observatory'], { ...KEY, PHARGUS_OBSERVATORY_URL: url })?.origin;
    expect(origin('https://intake.example/otlp')).toBe('https://intake.example');
    expect(origin('http://127.0.0.1:9/otlp')).toBe('http://127.0.0.1:9');
    expect(origin('')).toBe(new URL(DEFAULT_OBSERVATORY_URL).origin);
  });

  it.each(['http://intake.example/', 'https://user:pasted@intake.example/', 'pasted'])(
    'refuses the address %s without quoting it',
    (url) => {
      expect(refusal(['--otlp-observatory'], { ...KEY, PHARGUS_OBSERVATORY_URL: url })).toBe(
        'PHARGUS_OBSERVATORY_URL must be https:, or http: to a loopback host, without a username or password',
      );
    },
  );

  it('wins over the endpoint variable, whose address and headers are not read', () => {
    const env = {
      ...KEY,
      OTEL_EXPORTER_OTLP_ENDPOINT: 'not a url',
      OTEL_EXPORTER_OTLP_HEADERS: 'not headers',
    };
    expect(otlp(['--otlp-observatory'], env)).toMatchObject({
      kind: 'observatory',
      headers: { authorization: 'Bearer test-key' },
      overridden: ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS'],
    });
  });

  it.each<[string, NodeJS.ProcessEnv, readonly string[]]>([
    [
      'the endpoint alone',
      { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://h' },
      ['OTEL_EXPORTER_OTLP_ENDPOINT'],
    ],
    [
      'the endpoint and empty headers',
      { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://h', OTEL_EXPORTER_OTLP_HEADERS: '' },
      ['OTEL_EXPORTER_OTLP_ENDPOINT'],
    ],
    ['headers alone', { OTEL_EXPORTER_OTLP_HEADERS: 'a=b' }, []],
  ])('names as ignored only what is set: %s', (_what, env, overridden) => {
    expect(otlp(['--otlp-observatory'], { ...KEY, ...env })?.overridden).toEqual(overridden);
  });

  const TOGETHER = 'cannot be used together: OTLP goes to one destination';
  it.each<[string, readonly string[], NodeJS.ProcessEnv, string]>([
    [
      '--otlp-observatory',
      ['--otlp-observatory'],
      {},
      `--otlp-endpoint and --otlp-observatory ${TOGETHER}`,
    ],
    ...['1', 'true'].map((value): [string, readonly string[], NodeJS.ProcessEnv, string] => [
      `PHARGUS_OBSERVATORY=${value}`,
      [],
      { PHARGUS_OBSERVATORY: value },
      `--otlp-endpoint and PHARGUS_OBSERVATORY ${TOGETHER}; set PHARGUS_OBSERVATORY=0 to turn the observatory off for this run`,
    ]),
  ])(
    'is refused next to --otlp-endpoint: %s, with or without the key',
    (_what, flags, env, message) => {
      const argv = ['--otlp-endpoint', 'http://pasted:4318', ...flags];
      expect(refusal(argv, env)).toBe(message);
      expect(refusal(argv, { ...KEY, ...env })).toBe(message);
    },
  );

  it('leaves --otlp-endpoint alone with PHARGUS_OBSERVATORY=0', () => {
    const env = { ...KEY, PHARGUS_OBSERVATORY: '0' };
    expect(otlp(['--otlp-endpoint', 'http://h'], env)).toMatchObject({
      kind: 'endpoint',
      source: '--otlp-endpoint',
    });
  });

  it('still refuses an empty --otlp-endpoint first', () => {
    expect(refusal(['--otlp-endpoint=', '--otlp-observatory'], KEY)).toBe(
      '--otlp-endpoint must not be empty',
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
    '--otlp-observatory',
    'PHARGUS_OBSERVATORY ',
    'PHARGUS_OBSERVATORY_URL',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_HEADERS',
    'otlp.sent',
    'otlp.dropped',
    'PHARGUS_PHARN_PREVIEW_KEY',
    '(OTEL_EXPORTER_OTLP_ENDPOINT=)',
    'or with --otlp-endpoint',
    'accepted whole',
    DEFAULT_OBSERVATORY_URL,
  ])('names %s', (name) => {
    expect(USAGE).toContain(name);
  });
});
