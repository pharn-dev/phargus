// Symbolization worker: built files and source maps are read and parsed here, through
// ../source-map-file.ts (shared with the in-process error frame mapper), never on the caller's
// event loop. Node core only; erasable TypeScript only (Node type stripping loads this source under
// vitest, which is why the shared file is imported by its .ts name: the build rewrites it to .js).
//
// Every read is capped at `maxFileBytes`, and when the caller names `roots` every file read (built
// file and source map) must resolve, through realpath, inside one of them. Parse failures carry
// fixed reasons: V8's JSON.parse message quotes the start of the input, which must not leak.
import { parentPort } from 'node:worker_threads';
import {
  builtFileOf,
  loadSourceMap,
  originalPositionFor,
  realRoots,
  type LoadedMap,
  type MapReadLimits,
} from '../source-map-file.ts';
import type { SerializedError, TaskReply, TaskRequest } from '../worker-pool.js';
import type { SymbolizeResult } from '../stack-symbolization.js';

type Frame = { url: string; line: number; column: number };

if (parentPort === null) throw new Error('symbolize worker must run in a worker thread');
const port = parentPort;

const UNCHANGED: SymbolizeResult = { status: 'unchanged' };

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseFrames(payload: unknown): Frame[] {
  const request = payload as { frames?: unknown } | null;
  if (typeof request !== 'object' || request === null) throw new Error('payload must be an object');
  const frames = request.frames;
  if (!Array.isArray(frames)) throw new Error('frames must be an array');
  return frames.map((item: unknown, index: number): Frame => {
    const frame = item as { url?: unknown; line?: unknown; column?: unknown } | null;
    if (
      typeof frame !== 'object' ||
      frame === null ||
      typeof frame.url !== 'string' ||
      !isPositiveInt(frame.line) ||
      !isPositiveInt(frame.column)
    ) {
      throw new Error(`frames[${index}] must have a string url and positive integer line, column`);
    }
    return { url: frame.url, line: frame.line, column: frame.column };
  });
}

/** The caller's limits; `roots` as sent (not yet real paths). */
function parseLimits(payload: unknown): MapReadLimits {
  const request = payload as { roots?: unknown; maxFileBytes?: unknown };
  const { roots, maxFileBytes } = request;
  if (!isPositiveInt(maxFileBytes)) throw new Error('maxFileBytes must be a positive safe integer');
  if (roots === undefined) return { roots: undefined, maxFileBytes };
  if (!Array.isArray(roots) || !roots.every((root) => typeof root === 'string' && root !== '')) {
    throw new Error('roots must be an array of non-empty strings');
  }
  return { roots: roots as string[], maxFileBytes };
}

function mapped(loaded: LoadedMap & { kind: 'map' }, frame: Frame): SymbolizeResult {
  const position = originalPositionFor(loaded, frame.line, frame.column);
  return position === undefined ? UNCHANGED : { status: 'mapped', ...position };
}

async function handle(payload: unknown): Promise<SymbolizeResult[]> {
  const frames = parseFrames(payload);
  const limits = parseLimits(payload);
  const roots = await realRoots(limits.roots);
  const results: SymbolizeResult[] = frames.map(() => UNCHANGED);
  const byFile = new Map<string, number[]>();
  frames.forEach((frame, index) => {
    const file = builtFileOf(frame.url);
    if (file === undefined) return;
    const indices = byFile.get(file);
    if (indices === undefined) byFile.set(file, [index]);
    else indices.push(index);
  });

  for (const [file, indices] of byFile) {
    const loaded = await loadSourceMap(file, { roots, maxFileBytes: limits.maxFileBytes });
    if (loaded.kind === 'none') continue;
    for (const index of indices) {
      const frame = frames[index];
      if (frame === undefined) continue;
      results[index] =
        loaded.kind === 'malformed'
          ? { status: 'malformed', file, reason: loaded.reason }
          : mapped(loaded, frame);
    }
  }
  return results;
}

function serialize(error: unknown): SerializedError {
  if (error instanceof Error) {
    return error.stack === undefined
      ? { name: error.name, message: error.message }
      : { name: error.name, message: error.message, stack: error.stack };
  }
  return { name: 'Error', message: String(error) };
}

port.on('message', (request: TaskRequest) => {
  handle(request.payload)
    .then(
      (value): TaskReply => ({ id: request.id, ok: true, value }),
      (error: unknown): TaskReply => ({ id: request.id, ok: false, error: serialize(error) }),
    )
    .then((reply) => {
      port.postMessage(reply);
    })
    .catch((error: unknown) => {
      port.postMessage({ id: request.id, ok: false, error: serialize(error) } satisfies TaskReply);
    });
});
