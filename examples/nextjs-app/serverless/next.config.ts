import { resolve } from 'node:path';
import type { NextConfig } from 'next';
import { addNextServerSourceMapsToTraces } from '@pharn-dev/phargus/analyzer';

// `@pharn-dev/phargus` is linked from the repository root (`npm install --no-save ../../..`), so
// Turbopack's root is the repository: the linked package's files must lie inside it. An app that
// installs the package from npm needs no `turbopack.root`.
const nextConfig: NextConfig = {
  turbopack: { root: resolve(process.cwd(), '../../..') },
  // Ship each server chunk's .map (without sourcesContent) with the function, so reportNextError
  // sends the source path and line of a frame instead of its built position (CORE-550).
  // PHARGUS_NO_SOURCE_MAPS=1 skips it, to see the frames sent unmapped.
  compiler: {
    runAfterProductionCompile: async ({ distDir }) => {
      if (process.env.PHARGUS_NO_SOURCE_MAPS === '1') return;
      await addNextServerSourceMapsToTraces(distDir);
    },
  },
};

export default nextConfig;
