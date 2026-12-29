import { cpSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, tempDir } from '../../test/support.js';
import {
  loadSourceMap,
  originalPositionFor,
  realRoots,
  type LoadedMap,
} from './source-map-file.js';

// CORE-550: the .map file next to a built chunk, read here as the symbolization worker reads it. The
// fixture is a Turbopack-shaped Next.js server chunk (one minified line, a URL-encoded
// sourceMappingURL, sources relative to the chunk) whose `Error(` call at line 1, column 52 is
// lib/thrower.ts line 10, column 21; the `nomap` chunk is the same code deployed without its map.

const FIXTURE = fileURLToPath(new URL('./fixtures/next-server', import.meta.url));
const MAPPED = '[root-of-the-server]__boom._.js';
const MAX_BYTES = 1024 * 1024;

let root: string;
let chunks: string;

afterAll(cleanup, 60_000);
beforeEach(() => {
  root = realpathSync(tempDir('pharn-node-diagnostics-source-map-file-'));
  cpSync(FIXTURE, root, { recursive: true });
  chunks = join(root, '.next', 'server', 'chunks', 'ssr');
});

async function load(chunk: string, maxFileBytes = MAX_BYTES, roots = [root]): Promise<LoadedMap> {
  // As the worker does: on Windows `realRoots` also spells out a short name (`RUNNER~1`).
  return loadSourceMap(join(chunks, chunk), { roots: await realRoots(roots), maxFileBytes });
}

async function decoded(chunk: string): Promise<LoadedMap & { kind: 'map' }> {
  const loaded = await load(chunk);
  if (loaded.kind !== 'map') throw new Error(`expected a decoded map, got ${loaded.kind}`);
  return loaded;
}

describe('loadSourceMap', () => {
  it('finds the map of a Next.js chunk by its URL-encoded name and maps the throw', async () => {
    expect(originalPositionFor(await decoded(MAPPED), 1, 52)).toEqual({
      url: pathToFileURL(join(root, 'lib', 'thrower.ts')).href,
      line: 10,
      column: 21,
    });
  });

  it('never guesses a line: a position the map does not cover has no source', async () => {
    // Line 3 is the sourceMappingURL comment: the map has no segment on it.
    expect(originalPositionFor(await decoded(MAPPED), 3, 1)).toBeUndefined();
  });

  it('has no map for a chunk deployed without one, or outside the roots', async () => {
    expect(await load('[root-of-the-server]__nomap._.js')).toEqual({ kind: 'none' });
    const elsewhere = realpathSync(tempDir('pharn-node-diagnostics-source-map-root-'));
    expect(await load(MAPPED, MAX_BYTES, [elsewhere])).toEqual({ kind: 'none' });
  });

  it('says why a map cannot be used, without its text', async () => {
    writeFileSync(join(chunks, 'bad.js'), 'throw 1;\n//# sourceMappingURL=bad.js.map\n');
    writeFileSync(join(chunks, 'bad.js.map'), '{"version":3,');
    expect(await load('bad.js')).toEqual({
      kind: 'malformed',
      reason: 'source map is not valid JSON',
    });
    writeFileSync(join(chunks, 'bad.js.map'), ' '.repeat(100));
    expect(await load('bad.js', 64)).toEqual({
      kind: 'malformed',
      reason: 'source map is over the 64-byte maxFileBytes limit',
    });
  });

  it('holds no sourcesContent in a loaded map (CORE-601)', async () => {
    writeFileSync(join(chunks, 'secret.js'), 'throw 1;\n//# sourceMappingURL=secret.js.map\n');
    writeFileSync(
      join(chunks, 'secret.js.map'),
      JSON.stringify({
        version: 3,
        sources: ['../../../../lib/secret.ts'],
        sourcesContent: ['const apiKey = "sk-CORE-601";'],
        names: [],
        mappings: 'AAAA',
      }),
    );
    const { map } = await decoded('secret.js');
    expect(JSON.stringify(map.payload)).not.toContain('sk-CORE-601');
  });
});
