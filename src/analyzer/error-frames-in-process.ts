import { stat } from 'node:fs/promises';
import type { ErrorFrame } from '../agent/error-record.js';
import { realRoot, toSourceFrame } from './source-frame.js';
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

/** Most maps the in-process cache holds. */
export const IN_PROCESS_MAP_CACHE_MAX_ENTRIES = 128;
/** Estimated heap the cached maps may use: 20 bytes per byte of `mappings` (LIMITS section 4). */
export const IN_PROCESS_MAP_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const HEAP_BYTES_PER_MAPPING_BYTE = 20;

type CacheEntry = { stamp: string; loaded: Promise<LoadedMap>; bytes: number };
const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;

/** What the cache holds now: entries and estimated heap bytes. */
export function inProcessMapCacheStats(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes: cacheBytes };
}

/** Empties the cache (for tests and for a caller that wants the memory back). */
export function clearInProcessMapCache(): void {
  cache.clear();
  cacheBytes = 0;
}

function drop(key: string): void {
  const entry = cache.get(key);
  if (entry === undefined) return;
  cache.delete(key);
  cacheBytes -= entry.bytes;
}

function evict(): void {
  for (const key of cache.keys()) {
    if (
      cache.size <= IN_PROCESS_MAP_CACHE_MAX_ENTRIES &&
      cacheBytes <= IN_PROCESS_MAP_CACHE_MAX_BYTES
    ) {
      return;
    }
    drop(key);
  }
}

/** Size and modification time of the built file; `missing` when it cannot be stat'ed. */
async function stampOf(file: string): Promise<string> {
  try {
    const { size, mtimeMs } = await stat(file);
    return `${String(size)}:${String(mtimeMs)}`;
  } catch {
    // No file: the load below answers `none`, and that answer is cached under this stamp.
    return 'missing';
  }
}

function cachedMap(key: string, stamp: string, load: () => Promise<LoadedMap>): Promise<LoadedMap> {
  const hit = cache.get(key);
  if (hit !== undefined && hit.stamp === stamp) {
    // Re-insert: the Map's order is the recency order.
    cache.delete(key);
    cache.set(key, hit);
    return hit.loaded;
  }
  if (hit !== undefined) drop(key);
  const entry: CacheEntry = { stamp, loaded: load(), bytes: 0 };
  cache.set(key, entry);
  entry.loaded.then(
    (loaded) => {
      if (cache.get(key) !== entry) return;
      if (loaded.kind === 'map') {
        entry.bytes = loaded.mappingBytes * HEAP_BYTES_PER_MAPPING_BYTE;
        cacheBytes += entry.bytes;
      }
      evict();
    },
    () => {
      // An unexpected file system error is not remembered: the next call tries again.
      if (cache.get(key) === entry) drop(key);
    },
  );
  return entry.loaded;
}

function isPosition(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Maps error frames to source positions in the calling process, for a serverless function where
 * there is no worker pool and no `pharn-node-diagnostics serve` (CORE-550): each frame through the source map its
 * built file names (for Next.js, the `.map` next to the server chunk), each built file read once.
 * The result is the same as `createErrorFrameSymbolizer`'s, in order: a mapped frame names its
 * source file, line and column, with `inApp` and a repository-relative `path`; a frame that cannot
 * be mapped (no map, a malformed or oversized map, a position the map does not cover, a file
 * outside the root) keeps its built position and is flagged `unmapped: true`, never a guessed line.
 * Only a map's mappings are used; its `sourcesContent` is never copied into a frame.
 *
 * The first read of a chunk's map is the cost (a JSON parse on this event loop). The decoded map is
 * then kept in the process (CORE-601), so a later error, or one arriving while the map loads, does
 * not read it again. The cache is keyed by the resolved root, `maxFileBytes` and the built file, and
 * is bounded: at most IN_PROCESS_MAP_CACHE_MAX_ENTRIES maps and an estimate of
 * IN_PROCESS_MAP_CACHE_MAX_BYTES of heap (20 bytes per byte of `mappings`), least recently used
 * first out. A built file whose size or modification time changed is read again. A missing or
 * unusable map is cached too (as unmapped) until its built file changes. It rejects only on an
 * invalid option or an unexpected file system error.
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
  // No `path.resolve` (see source-frame.ts): realpath makes a relative root absolute itself.
  const root = realRoot(repoRoot ?? process.cwd());
  const roots = await realRoots([root]);
  const mapOf = async (file: string): Promise<LoadedMap> => {
    const stamp = await stampOf(file);
    // No await between the lookup and the insert: calls that need one map share one load.
    return cachedMap(`${root}\0${String(maxFileBytes)}\0${file}`, stamp, () =>
      loadSourceMap(file, { roots, maxFileBytes }),
    );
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
      return toSourceFrame(frame, { original }, root);
    }),
  );
}
