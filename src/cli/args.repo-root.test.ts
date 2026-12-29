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

describe('pharn-node-diagnostics serve: --repo-root parsing', () => {
  it('is off by default', () => {
    expect(serveOptions(['serve']).repoRoot).toBeUndefined();
  });

  it('takes --repo-root, resolved to an absolute path', () => {
    expect(serveOptions(['serve', '--repo-root', 'app']).repoRoot).toBe(resolve('app'));
  });

  it('falls back to a non-empty PHARN_NODE_DIAGNOSTICS_REPO_ROOT, and the flag wins over it', () => {
    expect(serveOptions(['serve'], { PHARN_NODE_DIAGNOSTICS_REPO_ROOT: '/srv/app' }).repoRoot).toBe(
      resolve('/srv/app'),
    );
    expect(
      serveOptions(['serve'], { PHARN_NODE_DIAGNOSTICS_REPO_ROOT: '' }).repoRoot,
    ).toBeUndefined();
    expect(
      serveOptions(['serve', '--repo-root=/srv/flag'], {
        PHARN_NODE_DIAGNOSTICS_REPO_ROOT: '/srv/env',
      }).repoRoot,
    ).toBe(resolve('/srv/flag'));
  });

  it('refuses an empty --repo-root', () => {
    expect(() => parseServeArgs(['serve', '--repo-root='], {})).toThrow(UsageError);
  });
});
