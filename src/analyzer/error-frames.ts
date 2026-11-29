import { resolve } from 'node:path';
import type { ErrorFrame } from '../agent/error-record.js';
import { realRoot, toSourceFrame } from './source-frame.js';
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
