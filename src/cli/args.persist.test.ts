import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UsageError, parseServeArgs, type ServeOptions } from './args.js';

function serveOptions(argv: readonly string[], env: NodeJS.ProcessEnv = {}): ServeOptions {
  const parsed = parseServeArgs(argv, env);
  if (parsed.kind !== 'serve') {
    throw new Error(`expected a serve command, got ${parsed.kind}`);
  }
  return parsed.options;
}

describe('phargus serve: --persist parsing', () => {
  it('is off by default', () => {
    expect(serveOptions(['serve']).persist).toBeUndefined();
  });

  it('takes --persist, resolved to an absolute path', () => {
    expect(serveOptions(['serve', '--persist', 'windows.ndjson']).persist).toBe(
      resolve('windows.ndjson'),
    );
  });

  it('falls back to a non-empty PHARGUS_PERSIST, and the flag wins over it', () => {
    expect(serveOptions(['serve'], { PHARGUS_PERSIST: '/var/phargus/w' }).persist).toBe(
      resolve('/var/phargus/w'),
    );
    expect(serveOptions(['serve'], { PHARGUS_PERSIST: '' }).persist).toBeUndefined();
    expect(
      serveOptions(['serve', '--persist=/srv/flag'], { PHARGUS_PERSIST: '/srv/env' }).persist,
    ).toBe(resolve('/srv/flag'));
  });

  it('refuses an empty --persist or one without a value', () => {
    expect(() => parseServeArgs(['serve', '--persist='], {})).toThrow(
      new UsageError('--persist must not be empty'),
    );
    expect(() => parseServeArgs(['serve', '--persist'], {})).toThrow(UsageError);
  });
});
