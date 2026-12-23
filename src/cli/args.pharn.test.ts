import { describe, expect, it } from 'vitest';
import { parseServeArgs, type ServeOptions } from './args.js';
import { USAGE } from './usage.js';

// CORE-524: `phargus serve` reads the pharn.dev key and address from the environment, as it reads
// PHARGUS_TOKEN; there is no flag, so the key never shows in the process list.

function serveOptions(argv: readonly string[], env: NodeJS.ProcessEnv = {}): ServeOptions {
  const parsed = parseServeArgs(argv, env);
  if (parsed.kind !== 'serve') throw new Error(`expected a serve command, got ${parsed.kind}`);
  return parsed.options;
}

describe('phargus serve: the pharn.dev link settings', () => {
  it('is off without PHARGUS_PHARN_KEY, and an empty one is unset', () => {
    expect(serveOptions(['serve']).pharnKey).toBeUndefined();
    expect(serveOptions(['serve'], { PHARGUS_PHARN_KEY: '' }).pharnKey).toBeUndefined();
  });

  it('reads the key and the address from the environment', () => {
    const options = serveOptions(['serve'], {
      PHARGUS_PHARN_KEY: 'test-key',
      PHARGUS_PHARN_URL: 'http://127.0.0.1:9/api/v1/errors',
    });
    expect(options.pharnKey).toBe('test-key');
    expect(options.pharnUrl).toBe('http://127.0.0.1:9/api/v1/errors');
    expect(serveOptions(['serve'], { PHARGUS_PHARN_URL: '' }).pharnUrl).toBeUndefined();
  });

  it('reads the schema version from the environment, as given', () => {
    const read = (value: string) =>
      serveOptions(['serve'], { PHARGUS_PHARN_SCHEMA_VERSION: value }).pharnSchemaVersion;
    expect([read('2'), read('v2'), read('')]).toEqual(['2', 'v2', undefined]);
  });

  it('takes no flag for the key', () => {
    expect(() => parseServeArgs(['serve', '--pharn-key', 'x'], {})).toThrow(/pharn-key/);
  });

  it('the help names the variables', () => {
    expect(USAGE).toContain('PHARGUS_PHARN_KEY');
    expect(USAGE).toContain('PHARGUS_PHARN_URL');
    expect(USAGE).toContain('PHARGUS_PHARN_SCHEMA_VERSION');
    expect(USAGE).toContain('pharn.dropped');
  });
});
