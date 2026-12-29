import { describe, expect, it } from 'vitest';
import { DEFAULT_PHARN_URL } from '../pharn/index.js';
import { parseServeArgs, UsageError, type ServeOptions } from './args.js';
import { USAGE } from './usage.js';

// CORE-524: `pharn-node-diagnostics serve` reads the pharn.dev key and address from the environment, as it reads
// PHARN_NODE_DIAGNOSTICS_TOKEN; there is no flag, so the key never shows in the process list.

function serveOptions(argv: readonly string[], env: NodeJS.ProcessEnv = {}): ServeOptions {
  const parsed = parseServeArgs(argv, env);
  if (parsed.kind !== 'serve') throw new Error(`expected a serve command, got ${parsed.kind}`);
  return parsed.options;
}

describe('pharn-node-diagnostics serve: the pharn.dev link settings', () => {
  it('is off without PHARN_NODE_DIAGNOSTICS_PHARN_KEY, and an empty one is unset', () => {
    expect(serveOptions(['serve']).pharnKey).toBeUndefined();
    expect(
      serveOptions(['serve'], { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: '' }).pharnKey,
    ).toBeUndefined();
  });

  it('reads the key and the address from the environment', () => {
    const options = serveOptions(['serve'], {
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: 'test-key',
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: 'http://127.0.0.1:9/api/v1/errors',
    });
    expect(options.pharnKey).toBe('test-key');
    expect(options.pharnUrl).toBe('http://127.0.0.1:9/api/v1/errors');
    expect(
      serveOptions(['serve'], { PHARN_NODE_DIAGNOSTICS_PHARN_URL: '' }).pharnUrl,
    ).toBeUndefined();
  });

  it('reads the schema version from the environment, as given', () => {
    const read = (value: string) =>
      serveOptions(['serve'], { PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION: value })
        .pharnSchemaVersion;
    expect([read('2'), read('v2'), read('')]).toEqual(['2', 'v2', undefined]);
  });

  it('takes no flag for the key', () => {
    expect(() => parseServeArgs(['serve', '--pharn-key', 'x'], {})).toThrow(/pharn-key/);
  });

  it('the help names the variables', () => {
    expect(USAGE).toContain('PHARN_NODE_DIAGNOSTICS_PHARN_KEY');
    expect(USAGE).toContain('PHARN_NODE_DIAGNOSTICS_PHARN_URL');
    expect(USAGE).toContain('PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION');
    expect(USAGE).toContain('pharn.dropped');
    for (const name of [
      'PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES',
      'PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL',
      'pharn.messagesSent',
      'pharn.messagesDropped',
    ]) {
      expect(USAGE).toContain(name);
    }
  });
});

describe('pharn-node-diagnostics serve: the switch for redacted error messages (CORE-1136)', () => {
  const URL_SET = { PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: 'https://content.example/v1/logs' };
  const ALL = { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: 'test-key', ...URL_SET };
  const contentUrl = (env: NodeJS.ProcessEnv): string | undefined =>
    serveOptions(['serve'], env).pharnContentUrl;
  const refusal = (env: NodeJS.ProcessEnv): string => {
    try {
      contentUrl(env);
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError);
      return (error as Error).message;
    }
    throw new Error('expected a usage error');
  };

  it('is off without the switch, and an address alone does nothing, not even a bad one', () => {
    expect(contentUrl(ALL)).toBeUndefined();
    for (const value of ['', '0', 'false']) {
      expect(contentUrl({ ...ALL, PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: value })).toBeUndefined();
    }
    expect(contentUrl({ PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: 'not a url' })).toBeUndefined();
  });

  it('gives the address as it is with the switch on', () => {
    for (const value of ['1', 'true']) {
      expect(contentUrl({ ...ALL, PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: value })).toBe(
        'https://content.example/v1/logs',
      );
    }
    const loopback = 'http://127.0.0.1:9/any/path?x=1';
    expect(
      contentUrl({
        ...ALL,
        PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: '1',
        PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: loopback,
      }),
    ).toBe(loopback);
  });

  it('refuses any other switch value, a missing key and a missing or bad address, never quoting it', () => {
    expect(refusal({ ...ALL, PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: 'yes' })).toBe(
      'PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES must be 1, true, 0 or false',
    );
    for (const key of [undefined, '']) {
      expect(
        refusal({
          ...ALL,
          PHARN_NODE_DIAGNOSTICS_PHARN_KEY: key,
          PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: '1',
        }),
      ).toBe(
        'PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES needs a pharn.dev key: set PHARN_NODE_DIAGNOSTICS_PHARN_KEY',
      );
    }
    for (const url of [
      undefined,
      '',
      'content.example/v1/logs',
      'http://content.example/v1/logs',
      'ftp://127.0.0.1/',
      'https://user:pw@content.example/',
    ]) {
      expect(
        refusal({
          ...ALL,
          PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: '1',
          PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: url,
        }),
      ).toBe(
        'PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES needs an address: set PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL to an https: URL, or http: to a loopback host, without a username or password',
      );
    }
  });

  it('refuses the address error groups go to, configured or default, never quoting it', () => {
    const errors = 'https://errors.example/intake';
    for (const [pharnUrl, url] of [
      [undefined, DEFAULT_PHARN_URL],
      ['', `${DEFAULT_PHARN_URL}/`],
      [errors, errors],
      [errors, `${errors}/?x=1`],
      [errors, DEFAULT_PHARN_URL],
    ]) {
      const env = {
        ...ALL,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: pharnUrl,
        PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: url,
      };
      expect(refusal({ ...env, PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: '1' })).toBe(
        'PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL must not be the address error groups go to (PHARN_NODE_DIAGNOSTICS_PHARN_URL or its default)',
      );
      expect(contentUrl(env)).toBeUndefined();
    }
    const other = 'https://errors.example/messages';
    expect(
      contentUrl({
        ...ALL,
        PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: '1',
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors,
        PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: other,
      }),
    ).toBe(other);
  });

  it('takes no flag for it', () => {
    expect(() => parseServeArgs(['serve', '--pharn-messages'], {})).toThrow(/pharn-messages/);
  });
});
