import { describe, expect, it } from 'vitest';
import { parseServeArgs, type ServeOptions } from './args.js';
import { USAGE } from './usage.js';

function serveOptions(argv: readonly string[], env: NodeJS.ProcessEnv = {}): ServeOptions {
  const parsed = parseServeArgs(argv, env);
  if (parsed.kind !== 'serve') {
    throw new Error(`expected a serve command, got ${parsed.kind}`);
  }
  return parsed.options;
}

describe('pharn-node-diagnostics serve: --repo-subdir parsing (CORE-1148)', () => {
  const env = { PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR: 'apps/env' };

  it('is off by default', () => {
    expect(serveOptions(['serve']).repoSubdir).toBeUndefined();
  });

  it('falls back to PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR, and the flag wins over it', () => {
    expect(serveOptions(['serve'], env).repoSubdir).toBe('apps/env');
    expect(serveOptions(['serve', '--repo-subdir', 'apps/web'], env).repoSubdir).toBe('apps/web');
  });

  it('takes an empty flag as no folder, over the variable', () => {
    expect(serveOptions(['serve', '--repo-subdir='], env).repoSubdir).toBe('');
  });

  it('does not refuse a bad value: runServe warns about it', () => {
    expect(serveOptions(['serve', '--repo-subdir', '../x']).repoSubdir).toBe('../x');
  });

  it('is in the usage text, flag and variable', () => {
    expect(USAGE).toMatch(/^ {2}--repo-subdir <dir> /m);
    expect(USAGE).toMatch(/^ {2}PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR$/m);
  });
});
