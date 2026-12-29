import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UsageError, parseServeArgs } from './args.js';

function rulesOf(argv: readonly string[]): readonly string[] {
  const parsed = parseServeArgs(argv, {});
  if (parsed.kind !== 'serve') {
    throw new Error(`expected a serve command, got ${parsed.kind}`);
  }
  return parsed.options.rules;
}

describe('pharn-node-diagnostics serve: --rules parsing', () => {
  it('is empty by default', () => {
    expect(rulesOf(['serve'])).toEqual([]);
  });

  it('takes several files in flag order, resolved to absolute paths', () => {
    expect(rulesOf(['serve', '--rules', 'lag.json', '--rules=/srv/rules/slow.js'])).toEqual([
      resolve('lag.json'),
      resolve('/srv/rules/slow.js'),
    ]);
  });

  it('refuses an empty --rules or one without a value', () => {
    expect(() => parseServeArgs(['serve', '--rules='], {})).toThrow(
      new UsageError('--rules must not be empty'),
    );
    expect(() => parseServeArgs(['serve', '--rules'], {})).toThrow(UsageError);
  });
});
