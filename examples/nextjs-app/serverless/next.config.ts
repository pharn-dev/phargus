import { resolve } from 'node:path';
import type { NextConfig } from 'next';

// `@pharn-dev/phargus` is linked from the repository root (`npm install --no-save ../../..`), so
// Turbopack's root is the repository: the linked package's files must lie inside it. An app that
// installs the package from npm needs no config.
const nextConfig: NextConfig = {
  turbopack: { root: resolve(process.cwd(), '../../..') },
};

export default nextConfig;
