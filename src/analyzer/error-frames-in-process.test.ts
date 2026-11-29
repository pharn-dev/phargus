import { cpSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, tempDir } from '../../test/support.js';
import type { ErrorFrame } from '../agent/error-record.js';
import { mapErrorFramesInProcess } from './error-frames-in-process.js';

// CORE-550: a Next.js server error's frames are mapped inside the function that threw, through the
// .map file next to the chunk, with no worker pool and no `phargus serve`. The fixture is a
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
});

/** A copy of the fixture app in a temp directory (its real path, as the stack frames name it). */
function deployedApp(): string {
  const root = realpathSync(tempDir('phargus-in-process-'));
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
    const elsewhere = realpathSync(tempDir('phargus-in-process-root-'));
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
});
