import { cpSync, mkdirSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, tempDir } from '../../test/support.js';
import type { ErrorFrame } from '../agent/error-record.js';
import {
  clearInProcessMapCache,
  IN_PROCESS_MAP_CACHE_MAX_BYTES,
  IN_PROCESS_MAP_CACHE_MAX_ENTRIES,
  inProcessMapCacheStats,
  mapErrorFramesInProcess,
} from './error-frames-in-process.js';
import { loadSourceMap, realRoots } from './source-map-file.js';

// Counts the files the mapper opens (CORE-601): every read goes through `open`.
const opened: string[] = [];
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: ((...args: Parameters<typeof actual.open>) => {
      opened.push(String(args[0]));
      return actual.open(...args);
    }) as typeof actual.open,
  };
});
const mapReads = (): number => opened.filter((path) => path.endsWith('.map')).length;
void fsPromises;

// CORE-550: a Next.js server error's frames are mapped inside the function that threw, through the
// .map file next to the chunk, with no worker pool and no `pharn-node-diagnostics serve`. The fixture is a
// Turbopack-shaped server chunk (one minified line, a URL-encoded sourceMappingURL, sources relative
// to the chunk) whose `Error(` call at line 1, column 52 is lib/thrower.ts line 10, column 21; the
// `nomap` chunk is the same code deployed without its map.

const FIXTURE = fileURLToPath(new URL('./fixtures/next-server', import.meta.url));
const CHUNKS = join('.next', 'server', 'chunks', 'ssr');
const MAPPED_CHUNK = join(CHUNKS, '[root-of-the-server]__boom._.js');
const UNMAPPED_CHUNK = join(CHUNKS, '[root-of-the-server]__nomap._.js');

afterAll(cleanup, 60_000);
afterEach(() => {
  vi.restoreAllMocks();
  clearInProcessMapCache();
  opened.length = 0;
});

/** A copy of the fixture app in a temp directory (its real path, as the stack frames name it). */
function deployedApp(): string {
  const root = realpathSync(tempDir('pharn-node-diagnostics-in-process-'));
  cpSync(FIXTURE, root, { recursive: true });
  return root;
}

function frame(root: string, file: string, line: number, column: number): ErrorFrame {
  return { file: join(root, file), line, column, function: 'd' };
}

describe('mapErrorFramesInProcess', () => {
  it('maps a chunk frame to the repository path and line of the throw', async () => {
    const root = deployedApp();
    const [mapped] = await mapErrorFramesInProcess([frame(root, MAPPED_CHUNK, 1, 52)], {
      repoRoot: root,
    });
    expect(mapped).toEqual({
      file: join(root, 'lib', 'thrower.ts'),
      line: 10,
      column: 21,
      function: 'd',
      inApp: true,
      path: 'lib/thrower.ts',
    });
  });

  it('keeps the built position and flags `unmapped` when the chunk has no map', async () => {
    const root = deployedApp();
    const input = frame(root, UNMAPPED_CHUNK, 1, 52);
    const [result] = await mapErrorFramesInProcess([input], { repoRoot: root });
    expect(result).toEqual({
      ...input,
      inApp: true,
      path: '.next/server/chunks/ssr/[root-of-the-server]__nomap._.js',
      unmapped: true,
    });
  });

  it('never guesses a line: a position the map does not cover stays unmapped', async () => {
    const root = deployedApp();
    // Line 3 is the sourceMappingURL comment: the map has no segment on it.
    const input = frame(root, MAPPED_CHUNK, 3, 1);
    const [result] = await mapErrorFramesInProcess([input], { repoRoot: root });
    expect(result).toMatchObject({ file: input.file, line: 3, column: 1, unmapped: true });
  });

  it('maps every frame of one stack in order, reading each chunk once', async () => {
    const root = deployedApp();
    const frames: ErrorFrame[] = [
      frame(root, MAPPED_CHUNK, 1, 52),
      frame(root, MAPPED_CHUNK, 1, 85),
      { file: 'node:internal/process/task_queues', line: 103, column: 5 },
      frame(root, UNMAPPED_CHUNK, 1, 52),
    ];
    const results = await mapErrorFramesInProcess(frames, { repoRoot: root });
    expect(
      results.map(({ path, line, unmapped, inApp }) => ({ path, line, unmapped, inApp })),
    ).toEqual([
      { path: 'lib/thrower.ts', line: 10, unmapped: undefined, inApp: true },
      { path: 'lib/thrower.ts', line: 11, unmapped: undefined, inApp: true },
      { path: undefined, line: 103, unmapped: true, inApp: false },
      {
        path: '.next/server/chunks/ssr/[root-of-the-server]__nomap._.js',
        line: 1,
        unmapped: true,
        inApp: true,
      },
    ]);
    // The input frames are not changed.
    expect(frames[0]).toEqual(frame(root, MAPPED_CHUNK, 1, 52));
  });

  it('defaults the repository root to the working directory', async () => {
    const root = deployedApp();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const [mapped] = await mapErrorFramesInProcess([frame(root, MAPPED_CHUNK, 1, 52)]);
    expect(mapped).toMatchObject({ path: 'lib/thrower.ts', line: 10, inApp: true });
  });

  it('reads nothing outside the root: a chunk elsewhere is not in-app and stays unmapped', async () => {
    const app = deployedApp();
    const elsewhere = realpathSync(tempDir('pharn-node-diagnostics-in-process-root-'));
    const input = frame(app, MAPPED_CHUNK, 1, 52);
    const [result] = await mapErrorFramesInProcess([input], { repoRoot: elsewhere });
    expect(result).toEqual({ ...input, inApp: false, unmapped: true });
  });

  it('leaves a frame under node_modules out of the app, and a map over the cap unmapped', async () => {
    const root = deployedApp();
    const vendored = join('node_modules', 'lib', 'index.js');
    mkdirSync(join(root, 'node_modules', 'lib'), { recursive: true });
    cpSync(join(root, MAPPED_CHUNK), join(root, vendored));
    const [result] = await mapErrorFramesInProcess([frame(root, vendored, 1, 52)], {
      repoRoot: root,
    });
    expect(result).toMatchObject({ inApp: false, unmapped: true });
    expect(result).not.toHaveProperty('path');

    const [capped] = await mapErrorFramesInProcess([frame(root, MAPPED_CHUNK, 1, 52)], {
      repoRoot: root,
      maxFileBytes: 64,
    });
    expect(capped).toMatchObject({ line: 1, column: 52, unmapped: true });
  });

  it('flags a malformed map unmapped and never carries sourcesContent into a frame', async () => {
    const root = deployedApp();
    const chunks = join(root, CHUNKS);
    writeFileSync(join(chunks, 'bad.js'), 'throw 1;\n//# sourceMappingURL=bad.js.map\n');
    writeFileSync(join(chunks, 'bad.js.map'), '{"version":3,');
    writeFileSync(join(chunks, 'secret.js'), 'throw 1;\n//# sourceMappingURL=secret.js.map\n');
    writeFileSync(
      join(chunks, 'secret.js.map'),
      JSON.stringify({
        version: 3,
        sources: ['../../../../lib/secret.ts'],
        sourcesContent: ['const apiKey = "sk-CORE-550-NEVER-SENT";'],
        names: [],
        mappings: 'AAAA',
      }),
    );
    const results = await mapErrorFramesInProcess(
      [frame(root, join(CHUNKS, 'bad.js'), 1, 1), frame(root, join(CHUNKS, 'secret.js'), 1, 1)],
      { repoRoot: root },
    );
    expect(results[0]).toMatchObject({ line: 1, column: 1, unmapped: true });
    expect(results[1]).toMatchObject({ path: 'lib/secret.ts', line: 1, column: 1, inApp: true });
    expect(JSON.stringify(results)).not.toContain('NEVER-SENT');
  });

  it('leaves a frame with an impossible position unmapped instead of throwing', async () => {
    const root = deployedApp();
    const input = frame(root, MAPPED_CHUNK, 0, -1);
    const [result] = await mapErrorFramesInProcess([input], { repoRoot: root });
    expect(result).toMatchObject({ line: 0, column: -1, unmapped: true });
  });

  it('rejects options it cannot use', async () => {
    await expect(mapErrorFramesInProcess([], { repoRoot: '' })).rejects.toThrow(TypeError);
    await expect(mapErrorFramesInProcess([], { maxFileBytes: 0 })).rejects.toThrow(RangeError);
  });

  describe('map cache (CORE-601)', () => {
    it('reads a chunk map once for later calls', async () => {
      const root = deployedApp();
      const input = [frame(root, MAPPED_CHUNK, 1, 52)];
      const first = await mapErrorFramesInProcess(input, { repoRoot: root });
      expect(mapReads()).toBe(1);
      const second = await mapErrorFramesInProcess(input, { repoRoot: root });
      expect(mapReads()).toBe(1);
      expect(second).toEqual(first);
    });

    it('reads a chunk map once for ten concurrent calls', async () => {
      const root = deployedApp();
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          mapErrorFramesInProcess([frame(root, MAPPED_CHUNK, 1, 52)], { repoRoot: root }),
        ),
      );
      expect(mapReads()).toBe(1);
      for (const [mapped] of results) expect(mapped).toMatchObject({ path: 'lib/thrower.ts' });
    });

    it('stays within its bound over 1,000 distinct chunks', async () => {
      const root = deployedApp();
      // One write per chunk: the map is inline, so the run is cheap on a slow file system.
      const inline = Buffer.from(
        JSON.stringify({ version: 3, sources: ['../lib/a.ts'], names: [], mappings: 'AAAA' }),
      ).toString('base64');
      for (let index = 0; index < 1000; index += 1) {
        const body = `throw 1;\n//# sourceMappingURL=data:application/json;base64,${inline}\n`;
        writeFileSync(join(root, CHUNKS, `many-${String(index)}.js`), body);
      }
      for (let index = 0; index < 1000; index += 1) {
        await mapErrorFramesInProcess(
          [frame(root, join(CHUNKS, `many-${String(index)}.js`), 1, 1)],
          { repoRoot: root },
        );
      }
      const { entries, bytes } = inProcessMapCacheStats();
      expect(entries).toBe(IN_PROCESS_MAP_CACHE_MAX_ENTRIES);
      expect(bytes).toBeLessThanOrEqual(IN_PROCESS_MAP_CACHE_MAX_BYTES);
    }, 60_000);

    it('keeps the estimated heap of large maps within the byte bound', async () => {
      const root = deployedApp();
      const chunks = join(root, CHUNKS);
      const mappings = 'AAAA;'.repeat(200_000); // 1 MB of mappings: about 20 MB of heap
      for (const name of ['big-a', 'big-b', 'big-c']) {
        writeFileSync(
          join(chunks, `${name}.js`),
          `throw 1;\n//# sourceMappingURL=${name}.js.map\n`,
        );
        writeFileSync(
          join(chunks, `${name}.js.map`),
          JSON.stringify({ version: 3, sources: ['../../../../lib/a.ts'], names: [], mappings }),
        );
        await mapErrorFramesInProcess([frame(root, join(CHUNKS, `${name}.js`), 1, 1)], {
          repoRoot: root,
        });
      }
      const { entries, bytes } = inProcessMapCacheStats();
      expect(bytes).toBeLessThanOrEqual(IN_PROCESS_MAP_CACHE_MAX_BYTES);
      expect(entries).toBe(1);
    });

    it('never hands a map loaded under one root to a call with another', async () => {
      const app = deployedApp();
      const elsewhere = realpathSync(tempDir('pharn-node-diagnostics-in-process-root-'));
      const input = frame(app, MAPPED_CHUNK, 1, 52);
      const [inside] = await mapErrorFramesInProcess([input], { repoRoot: app });
      expect(inside).toMatchObject({ path: 'lib/thrower.ts', inApp: true });
      const [outside] = await mapErrorFramesInProcess([input], { repoRoot: elsewhere });
      expect(outside).toEqual({ ...input, inApp: false, unmapped: true });
    });

    it('never hands a map loaded under a larger maxFileBytes to a call with a smaller one', async () => {
      const root = deployedApp();
      const input = [frame(root, MAPPED_CHUNK, 1, 52)];
      const [mapped] = await mapErrorFramesInProcess(input, { repoRoot: root });
      expect(mapped).not.toHaveProperty('unmapped');
      const [capped] = await mapErrorFramesInProcess(input, { repoRoot: root, maxFileBytes: 64 });
      expect(capped).toMatchObject({ unmapped: true });
      const [again] = await mapErrorFramesInProcess(input, { repoRoot: root });
      expect(again).toEqual(mapped);
    });

    it('keeps a missing, malformed or oversized map unmapped on later calls', async () => {
      const root = deployedApp();
      const chunks = join(root, CHUNKS);
      writeFileSync(join(chunks, 'bad.js'), 'throw 1;\n//# sourceMappingURL=bad.js.map\n');
      writeFileSync(join(chunks, 'bad.js.map'), '{"version":3,');
      const inputs = [UNMAPPED_CHUNK, join(CHUNKS, 'bad.js'), MAPPED_CHUNK].map((file) =>
        frame(root, file, 1, 52),
      );
      for (const options of [{}, {}, { maxFileBytes: 64 }, { maxFileBytes: 64 }]) {
        const results = await mapErrorFramesInProcess(inputs, { repoRoot: root, ...options });
        const flags = results.map((result) => result.unmapped === true);
        expect(flags).toEqual([true, true, 'maxFileBytes' in options]);
      }
    });

    it('reads a built file again after it is replaced on disk', async () => {
      const root = deployedApp();
      const input = [frame(root, MAPPED_CHUNK, 1, 52)];
      await mapErrorFramesInProcess(input, { repoRoot: root });
      const chunk = join(root, MAPPED_CHUNK);
      const text = `${await fsPromises.readFile(chunk, 'utf8')}\n`;
      writeFileSync(chunk, text);
      utimesSync(chunk, new Date(0), new Date(1_000));
      await mapErrorFramesInProcess(input, { repoRoot: root });
      expect(mapReads()).toBe(2);
    });

    it('holds no sourcesContent in a loaded map', async () => {
      const root = deployedApp();
      const chunks = join(root, CHUNKS);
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
      const loaded = await loadSourceMap(join(chunks, 'secret.js'), {
        roots: await realRoots([root]),
        maxFileBytes: 1024 * 1024,
      });
      if (loaded.kind !== 'map') throw new Error('expected a decoded map');
      expect(JSON.stringify(loaded.map.payload)).not.toContain('sk-CORE-601');
    });
  });
});
