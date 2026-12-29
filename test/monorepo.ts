import { cpSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A repository whose Next.js app is in `apps/web`; every path is absolute. */
export type Monorepo = {
  root: string;
  app: string;
  /** A built chunk with its map: 1:52 is `lib/thrower.ts` 10:21. */
  mappedChunk: string;
  /** The same chunk without a map. */
  unmappedChunk: string;
  dependency: string;
};

/** Writes the repository into the empty directory `dir`, from the analyzer's Next.js fixture. */
export function makeMonorepo(dir: string): Monorepo {
  const root = realpathSync(dir);
  const app = join(root, 'apps', 'web');
  cpSync(fileURLToPath(new URL('../src/analyzer/fixtures/next-server', import.meta.url)), app, {
    recursive: true,
  });
  mkdirSync(join(app, 'lib'));
  writeFileSync(join(app, 'lib', 'thrower.ts'), `${'// source\n'.repeat(12)}`);
  const chunks = join(app, '.next', 'server', 'chunks', 'ssr');
  return {
    root,
    app,
    mappedChunk: join(chunks, '[root-of-the-server]__boom._.js'),
    unmappedChunk: join(chunks, '[root-of-the-server]__nomap._.js'),
    dependency: join(app, 'node_modules', 'dep', 'index.js'),
  };
}
