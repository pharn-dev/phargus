import { Transform, type TransformCallback } from 'node:stream';
import { isErrorRecord, type ErrorFrame, type ErrorRecord } from '../agent/error-record.js';
import { MAX_ERROR_STRING_LENGTH, parseFrame } from './error-record.js';

/**
 * Maps an error's frames to source positions (CORE-523). The collector calls it once per error with
 * the frames it kept and expects as many frames back, in order, each with `inApp` set, `path` only
 * on an in-app frame and `unmapped: true` on a frame left at its built position.
 * `createErrorFrameSymbolizer(...).symbolize` from `pharn-node-diagnostics/analyzer` is one, run on a
 * Worker Thread.
 */
export type SymbolizeErrorFrames = (frames: readonly ErrorFrame[]) => Promise<ErrorFrame[]>;

/** Live counters of the collector's error symbolization; integers, saturating. */
export type ErrorSymbolization = {
  /** Errors whose frames the symbolizer returned. */
  readonly symbolized: number;
  /**
   * Errors the symbolizer failed on (it threw, rejected or returned frames of the wrong shape): each
   * is kept with the frames the agent wrote.
   */
  readonly failed: number;
  /** Errors passed on unsymbolized because MAX_PENDING_SYMBOLIZATIONS were already in flight. */
  readonly skipped: number;
};

/** Errors one `consume()` symbolizes at once; an error arriving past this is passed on as written. */
export const MAX_PENDING_SYMBOLIZATIONS = 32;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether `path` is a repository-relative path: `/`-separated, not absolute, no empty, `.` or `..`
 * segment, at most MAX_ERROR_STRING_LENGTH long. A frame never carries a full path in `path`.
 */
function isRepoPath(path: unknown): path is string {
  if (typeof path !== 'string' || path === '' || path.length > MAX_ERROR_STRING_LENGTH) {
    return false;
  }
  if (path.includes('\\') || /^[A-Za-z]:/.test(path)) {
    return false;
  }
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * The symbolization fields of `value` (a frame object): `{}` when it has none, undefined when they are
 * malformed (`inApp` not a boolean, `unmapped` not `true`, or a `path` that is not repo-relative or
 * sits on a frame that is not in-app).
 */
export function symbolizationFieldsOf(
  value: Record<string, unknown>,
): Pick<ErrorFrame, 'inApp' | 'path' | 'unmapped'> | undefined {
  const { inApp, path, unmapped } = value;
  if (inApp !== undefined && typeof inApp !== 'boolean') return undefined;
  if (unmapped !== undefined && unmapped !== true) return undefined;
  if (path !== undefined && (inApp !== true || !isRepoPath(path))) return undefined;
  return {
    ...(inApp === undefined ? {} : { inApp }),
    ...(path === undefined ? {} : { path }),
    ...(unmapped === undefined ? {} : { unmapped }),
  };
}

/** A symbolized frame as a fresh, bounded object, or undefined when it is malformed. */
function parseSymbolizedFrame(value: unknown): ErrorFrame | undefined {
  if (!isPlainObject(value) || typeof value.inApp !== 'boolean') return undefined;
  const frame = parseFrame(value);
  const fields = symbolizationFieldsOf(value);
  return frame === undefined || fields === undefined ? undefined : { ...frame, ...fields };
}

/** The symbolizer's reply as fresh frames, or undefined unless it is `count` well-formed frames. */
function parseReply(reply: unknown, count: number): ErrorFrame[] | undefined {
  if (!Array.isArray(reply) || reply.length !== count) return undefined;
  const frames: ErrorFrame[] = [];
  for (const entry of reply as unknown[]) {
    const frame = parseSymbolizedFrame(entry);
    if (frame === undefined) return undefined;
    frames.push(frame);
  }
  return frames;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Counters = { symbolized: number; failed: number; skipped: number };

function increment(counters: Counters, key: keyof Counters): void {
  if (counters[key] < Number.MAX_SAFE_INTEGER) counters[key] += 1;
}

/**
 * Object-mode Transform that symbolizes error records off the stream: an error is taken out of the
 * stream and pushed back, with the symbolizer's frames, when its reply comes; every other record
 * passes straight through. So a slow symbolizer never holds back samples or windows, and an error
 * lands in the window open when its frames come back. An error the symbolizer fails on is pushed
 * back as written, counted in `failed` and reported through `onFailure`; past
 * MAX_PENDING_SYMBOLIZATIONS in flight, an error passes through as written, counted in `skipped`.
 * No error is dropped: the stream ends only after every pending one is pushed.
 */
export function createErrorSymbolizationStage(
  symbolize: SymbolizeErrorFrames,
  counters: Counters,
  onFailure: (error: unknown) => void,
): Transform {
  let pending = 0;
  let flushed: TransformCallback | undefined;

  const run = async (record: ErrorRecord): Promise<ErrorRecord> => {
    try {
      const frames = parseReply(await symbolize(record.frames), record.frames.length);
      if (frames === undefined) {
        throw new TypeError('the error frame symbolizer returned frames of the wrong shape');
      }
      increment(counters, 'symbolized');
      return { ...record, frames };
    } catch (error) {
      increment(counters, 'failed');
      onFailure(error);
      return record;
    }
  };

  const stage = new Transform({
    objectMode: true,
    transform(record: unknown, _encoding, callback): void {
      if (!isErrorRecord(record) || record.frames.length === 0) {
        callback(null, record);
        return;
      }
      if (pending >= MAX_PENDING_SYMBOLIZATIONS) {
        increment(counters, 'skipped');
        callback(null, record);
        return;
      }
      pending += 1;
      run(record)
        .then((symbolized) => {
          if (!stage.destroyed) stage.push(symbolized);
        })
        .finally(() => {
          pending -= 1;
          if (pending === 0 && flushed !== undefined) {
            const done = flushed;
            flushed = undefined;
            done();
          }
        })
        .catch((error: unknown) => {
          // Only a throwing push or flush callback lands here: it fails the pipeline, never silently.
          stage.destroy(error instanceof Error ? error : new Error(messageOf(error)));
        });
      callback();
    },
    flush(callback): void {
      if (pending === 0) {
        callback();
        return;
      }
      flushed = callback;
    },
  });
  return stage;
}

/** The process warning for a run's first symbolization failure. */
export function symbolizationWarning(error: unknown): string {
  return (
    `collector: error frame symbolization failed (${messageOf(error)}); ` +
    'errors are kept with the frames the agent wrote'
  );
}
