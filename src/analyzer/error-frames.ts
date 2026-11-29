import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ErrorFrame } from '../agent/error-record.js';
import {
  createSymbolizationPool,
  symbolizeStackFrames,
  type SymbolizedFrame,
} from './stack-symbolization.js';
import type { WorkerPool } from './worker-pool.js';

/**
 * Largest built file or source map the error frame symbolizer reads, in bytes, unless
 * `maxFileBytes` says otherwise. Lower than the stack symbolizer's default: it runs beside a live
 * collector, and a larger map leaves its frames unmapped rather than costing the collector memory.
 */
export const DEFAULT_MAX_ERROR_MAP_BYTES = 32 * 1024 * 1024;

export type ErrorFrameSymbolizerOptions = {
  /**
   * The repository root: reads are confined to it (symlinks resolved), and every frame's path is
   * made relative to it. A relative value is resolved against the working directory once, here.
   */
  repoRoot: string;
  /**
   * A pool from `createSymbolizationPool()`. Left out, one worker pool is created on the first
   * error and closed by `close()`; a pool passed in is the caller's to close.
   */
  pool?: WorkerPool;
  /** Largest built file or source map read, in bytes; default DEFAULT_MAX_ERROR_MAP_BYTES. */
  maxFileBytes?: number;
  /** Per-call worker timeout in ms; the pool's own default when left out. */
  timeoutMs?: number;
};

export type ErrorFrameSymbolizer = {
  /**
   * Maps `frames` to source positions on the worker, in order (see `toSourceFrame` for each frame's
   * result). Rejects when the worker fails (a crash, a timeout, a full queue, a closed pool): the
   * caller keeps the frames it had. Bound to this object, so it can be passed on as a function, for
   * example as the collector's `symbolizeErrorFrames`.
   */
  readonly symbolize: (frames: readonly ErrorFrame[]) => Promise<ErrorFrame[]>;
  /** Closes the pool this symbolizer created; a pool passed in is left open. */
  close(): Promise<void>;
};

/** `file` as a local path: a `file:` URL converted, an absolute path as is, anything else undefined. */
function localPathOf(file: string): string | undefined {
  if (file.startsWith('file:')) {
    try {
      return fileURLToPath(file);
    } catch {
      // A file: URL naming a remote host or badly encoded names no local file.
      return undefined;
    }
  }
  return isAbsolute(file) ? file : undefined;
}

/** `path` relative to `root`, `/`-separated, or undefined when it is `root` itself or outside it. */
function relativeInside(path: string, root: string): string | undefined {
  const rel = relative(root, path);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined;
  }
  return rel.split(sep).join('/');
}

/** The repository path of an in-app file: inside `root` and under no `node_modules` directory. */
function appPathOf(relativePath: string | undefined): string | undefined {
  if (relativePath === undefined || relativePath.split('/').includes('node_modules')) {
    return undefined;
  }
  return relativePath;
}

/**
 * One frame's result:
 * - mapped to a source inside the root: the source position (`file` the absolute source path),
 *   `inApp` and `path` from it;
 * - mapped to a source outside the root: the mapping is refused, as for a frame no map covers;
 * - not mapped (no map, a malformed or oversized map, a file outside the root): the built position
 *   kept as written and `unmapped: true`, `inApp` and `path` from the built file.
 * `path` is set only on an in-app frame, so a full path is never in it.
 */
export function toSourceFrame(
  frame: ErrorFrame,
  result: SymbolizedFrame,
  root: string,
): ErrorFrame {
  const fn = frame.function === undefined ? {} : { function: frame.function };
  const original = result.original;
  const sourcePath = original === undefined ? undefined : localPathOf(original.url);
  const sourceRelative =
    sourcePath === undefined ? undefined : relativeInside(resolve(sourcePath), root);
  if (original !== undefined && sourcePath !== undefined && sourceRelative !== undefined) {
    const path = appPathOf(sourceRelative);
    return {
      file: sourcePath,
      line: original.line,
      column: original.column,
      ...fn,
      inApp: path !== undefined,
      ...(path === undefined ? {} : { path }),
    };
  }
  const builtPath = localPathOf(frame.file);
  const path = appPathOf(
    builtPath === undefined ? undefined : relativeInside(resolve(builtPath), root),
  );
  return {
    file: frame.file,
    line: frame.line,
    column: frame.column,
    ...fn,
    inApp: path !== undefined,
    ...(path === undefined ? {} : { path }),
    unmapped: true,
  };
}

/**
 * `root` with symlinks resolved, as the stack frames name files (Node reports a module's real path);
 * `root` itself when it cannot be resolved (it then confines every read to nothing).
 */
export function realRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    // A missing root: no file is read and every frame is left at its built position.
    return root;
  }
}

/**
 * A symbolizer for error frames (CORE-523): each frame is mapped through the source map its built
 * file names, on the analyzer's symbolization worker, with the worker's caps and with reads confined
 * to `repoRoot`; then its path is made relative to `repoRoot`.
 */
export function createErrorFrameSymbolizer(
  options: ErrorFrameSymbolizerOptions,
): ErrorFrameSymbolizer {
  if (typeof options.repoRoot !== 'string' || options.repoRoot === '') {
    throw new TypeError('repoRoot must be a non-empty string');
  }
  const root = realRoot(resolve(options.repoRoot));
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_ERROR_MAP_BYTES;
  let owned: WorkerPool | undefined;
  let closed = false;

  const poolFor = (): WorkerPool => {
    if (options.pool !== undefined) return options.pool;
    owned ??= createSymbolizationPool();
    return owned;
  };

  const symbolize = async (frames: readonly ErrorFrame[]): Promise<ErrorFrame[]> => {
    if (closed) throw new Error('the error frame symbolizer is closed');
    const results = await symbolizeStackFrames(
      frames.map(({ file, line, column }) => ({ url: file, line, column })),
      {
        pool: poolFor(),
        roots: [root],
        maxFileBytes,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      },
    );
    return frames.map((frame, index) =>
      toSourceFrame(frame, results[index] as SymbolizedFrame, root),
    );
  };

  return {
    symbolize,
    async close(): Promise<void> {
      closed = true;
      await owned?.close();
    },
  };
}
