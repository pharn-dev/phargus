export { createWorkerPool, DEFAULT_RESOURCE_LIMITS } from './worker-pool.js';
export type { WorkerPool, WorkerPoolOptions } from './worker-pool.js';
export {
  WorkerCrashedError,
  WorkerPoolClosedError,
  WorkerQueueFullError,
  WorkerTaskError,
  WorkerTaskTimeoutError,
} from './worker-errors.js';
export {
  createHeapSnapshotPool,
  DEFAULT_MAX_SNAPSHOT_BYTES,
  diffHeapSnapshots,
  heapSnapshotTimeoutMs,
  HeapSnapshotTooLargeError,
  summarizeHeapSnapshot,
} from './heap-snapshot.js';
export {
  createSymbolizationPool,
  DEFAULT_MAX_SOURCE_FILE_BYTES,
  MalformedSourceMapError,
  symbolizeStackFrames,
} from './stack-symbolization.js';
export type { OriginalPosition, StackFrame, SymbolizedFrame } from './stack-symbolization.js';
export {
  createErrorFrameSymbolizer,
  DEFAULT_MAX_ERROR_MAP_BYTES,
  type ErrorFrameSymbolizer,
  type ErrorFrameSymbolizerOptions,
} from './error-frames.js';
export {
  DEFAULT_MAX_IN_PROCESS_MAP_BYTES,
  mapErrorFramesInProcess,
  type InProcessFrameMapOptions,
} from './error-frames-in-process.js';
export {
  addNextServerSourceMapsToTraces,
  type NextServerSourceMapsResult,
} from './next-server-source-maps.js';
export type {
  HeapSnapshotDiff,
  HeapSnapshotDiffEntry,
  HeapSnapshotSummary,
  HeapSnapshotTypeStats,
} from './heap-snapshot.js';
