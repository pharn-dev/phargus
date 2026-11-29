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
      PHARGUS_PHARN_KEY: 'phk_test_1',
      PHARGUS_PHARN_URL: 'http://127.0.0.1:9/api/v1/errors',
    });
    expect(options.pharnKey).toBe('phk_test_1');
    expect(options.pharnUrl).toBe('http://127.0.0.1:9/api/v1/errors');
    expect(serveOptions(['serve'], { PHARGUS_PHARN_URL: '' }).pharnUrl).toBeUndefined();
  });

  it('takes no flag for the key', () => {
    expect(() => parseServeArgs(['serve', '--pharn-key', 'x'], {})).toThrow(/pharn-key/);
  });

  it('the help names both variables', () => {
    expect(USAGE).toContain('PHARGUS_PHARN_KEY');
    expect(USAGE).toContain('PHARGUS_PHARN_URL');
    expect(USAGE).toContain('pharn.dropped');
  });
});
