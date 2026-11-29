import { resolve } from 'node:path';
import type { ErrorFrame } from '../agent/error-record.js';
import { realRoot, toSourceFrame } from './error-frames.js';
import {
  builtFileOf,
  loadSourceMap,
  originalPositionFor,
  realRoots,
  type LoadedMap,
  type SourcePosition,
} from './source-map-file.js';

/**
 * Largest built file or source map `mapErrorFramesInProcess` reads, in bytes, unless
 * `maxFileBytes` says otherwise. It parses on the caller's own event loop, so it is lower than the
 * worker's caps: a larger map leaves its frames unmapped rather than stalling the function.
 */
export const DEFAULT_MAX_IN_PROCESS_MAP_BYTES = 8 * 1024 * 1024;

export type InProcessFrameMapOptions = {
  /**
   * The repository root as deployed: reads are confined to it (symlinks resolved), and every
   * frame's path is made relative to it. Default `process.cwd()`, which is the app's directory on a
   * Vercel function (`/var/task`) and under Next.js's standalone `server.js`.
   */
  repoRoot?: string;
  /** Largest built file or source map read, in bytes; default DEFAULT_MAX_IN_PROCESS_MAP_BYTES. */
  maxFileBytes?: number;
};

function isPosition(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Maps error frames to source positions in the calling process, for a serverless function where
 * there is no worker pool and no `phargus serve` (CORE-550): each frame through the source map its
 * built file names (for Next.js, the `.map` next to the server chunk), each built file read once.
 * The result is the same as `createErrorFrameSymbolizer`'s, in order: a mapped frame names its
 * source file, line and column, with `inApp` and a repository-relative `path`; a frame that cannot
 * be mapped (no map, a malformed or oversized map, a position the map does not cover, a file
 * outside the root) keeps its built position and is flagged `unmapped: true`, never a guessed line.
 * Only a map's mappings are used; its `sourcesContent` is never copied into a frame.
 *
 * The first read of a chunk's map is the cost (a JSON parse on this event loop); nothing is cached
 * between calls. It rejects only on an invalid option or an unexpected file system error.
 */
export async function mapErrorFramesInProcess(
  frames: readonly ErrorFrame[],
  options: InProcessFrameMapOptions = {},
): Promise<ErrorFrame[]> {
  const { repoRoot, maxFileBytes = DEFAULT_MAX_IN_PROCESS_MAP_BYTES } = options;
  if (repoRoot !== undefined && (typeof repoRoot !== 'string' || repoRoot === '')) {
    throw new TypeError('repoRoot must be a non-empty string');
  }
  if (!isPosition(maxFileBytes)) {
    throw new RangeError('maxFileBytes must be a positive safe integer');
  }
  const root = realRoot(resolve(repoRoot ?? process.cwd()));
  const roots = await realRoots([root]);
  const maps = new Map<string, Promise<LoadedMap>>();
  const mapOf = (file: string): Promise<LoadedMap> => {
    let loaded = maps.get(file);
    if (loaded === undefined) {
      loaded = loadSourceMap(file, { roots, maxFileBytes });
      maps.set(file, loaded);
    }
    return loaded;
  };

  return Promise.all(
    frames.map(async (frame) => {
      const { file, line, column } = frame;
      const built = builtFileOf(file);
      let original: SourcePosition | undefined;
      if (built !== undefined && isPosition(line) && isPosition(column)) {
        const loaded = await mapOf(built);
        if (loaded.kind === 'map') original = originalPositionFor(loaded, line, column);
      }
      return toSourceFrame(
        frame,
        { url: file, line, column, ...(original === undefined ? {} : { original }) },
        root,
      );
    }),
  );
}
