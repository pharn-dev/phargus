import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { repoRoot } from '../../test/support.js';

// CORE-1131: scripts/build.mjs writes package.json's version into both builds, and what sends it
// needs no runtime dependency.

const require = createRequire(import.meta.url);
const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
  version: string;
  dependencies?: unknown;
};

it.each(['esm', 'cjs'])('the %s build carries the version of package.json', (format) => {
  const sdk = require(join(repoRoot, 'dist', format, 'shared', 'sdk.js')) as Record<
    string,
    unknown
  >;
  expect(sdk['SDK_VERSION']).toBe(manifest.version);
  expect(sdk['USER_AGENT']).toBe(
    `pharn-node-diagnostics/${manifest.version} node/${process.versions.node}`,
  );
});

it('the package has no runtime dependencies', () => {
  expect(manifest).not.toHaveProperty('dependencies');
});
