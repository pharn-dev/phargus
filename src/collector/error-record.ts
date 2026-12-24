import {
  ERROR_CODE_PATTERN,
  ERROR_RECORD_TYPE,
  MAX_ERROR_CAUSES,
  type ErrorFrame,
  type ErrorRecord,
} from '../agent/error-record.js';

/** Longest string an error kept by the collector holds, in UTF-16 code units; longer ones are cut. */
export const MAX_ERROR_STRING_LENGTH = 512;

/** Frames an error kept by the collector holds: the innermost ones. */
export const MAX_COLLECTED_ERROR_FRAMES = 10;

/** How far ahead of the collector's clock an error's timestamp may be: 24 hours, in ms. */
const MAX_ERROR_FUTURE_MS = 24 * 60 * 60 * 1000;

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const ORIGINS: ReadonlySet<unknown> = new Set(['uncaught', 'rejection', 'handled']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * `text` cut to MAX_ERROR_STRING_LENGTH. A cut is copied through a Buffer: V8 may keep a plain
 * `slice` as a view of the whole parsed string, which would retain the long line.
 */
function cut(text: string): string {
  if (text.length <= MAX_ERROR_STRING_LENGTH) {
    return text;
  }
  return Buffer.from(text.slice(0, MAX_ERROR_STRING_LENGTH), 'utf16le').toString('utf16le');
}

/**
 * A frame's agent fields as a fresh object (`file` and `function` cut to MAX_ERROR_STRING_LENGTH), or
 * undefined without a string file and a positive integer line and column.
 */
export function parseFrame(value: unknown): ErrorFrame | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const { file, function: fn } = value;
  const line = positiveInt(value.line);
  const column = positiveInt(value.column);
  if (
    typeof file !== 'string' ||
    line === undefined ||
    column === undefined ||
    (fn !== undefined && typeof fn !== 'string')
  ) {
    return undefined;
  }
  const frame: ErrorFrame = { file: cut(file), line, column };
  if (fn !== undefined) {
    frame.function = cut(fn);
  }
  return frame;
}

/** The first MAX_ERROR_CAUSES class names, cut, or undefined unless `value` is an array of them. */
function parseCauses(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const causes: string[] = [];
  for (const cause of (value as unknown[]).slice(0, MAX_ERROR_CAUSES)) {
    if (typeof cause !== 'string' || cause === '') {
      return undefined;
    }
    causes.push(cut(cause));
  }
  return causes;
}

/**
 * Rebuild an error line as a fresh object holding only the agent's error fields: strings cut to
 * MAX_ERROR_STRING_LENGTH and the first MAX_COLLECTED_ERROR_FRAMES frames and MAX_ERROR_CAUSES causes
 * (the rest are not read).
 * Returns undefined when a field is missing or has the wrong type: a `pid` or `timestamp` that is not
 * a safe integer (or a timestamp more than 24 hours ahead of `now`), an unknown `origin`, an empty
 * `class`, a `code` the agent would not write, a trace id that is not 32 lowercase hex digits, a
 * `route` that is not a string, `causes` that is not an array of non-empty strings, or a kept frame
 * without a file, a positive line and column.
 */
export function parseErrorRecord(
  value: unknown,
  now: number = Date.now(),
): ErrorRecord | undefined {
  if (!isPlainObject(value) || value.type !== ERROR_RECORD_TYPE) {
    return undefined;
  }
  const { pid, timestamp, origin, class: className, code, message, traceId, route, frames } = value;
  const causes = value.causes === undefined ? [] : parseCauses(value.causes);
  if (
    !Number.isSafeInteger(pid) ||
    !Number.isSafeInteger(timestamp) ||
    (timestamp as number) < 0 ||
    (timestamp as number) > now + MAX_ERROR_FUTURE_MS ||
    !ORIGINS.has(origin) ||
    typeof className !== 'string' ||
    className === '' ||
    causes === undefined ||
    (code !== undefined && (typeof code !== 'string' || !ERROR_CODE_PATTERN.test(code))) ||
    (message !== undefined && typeof message !== 'string') ||
    (traceId !== undefined && (typeof traceId !== 'string' || !TRACE_ID_PATTERN.test(traceId))) ||
    (route !== undefined && typeof route !== 'string') ||
    !Array.isArray(frames)
  ) {
    return undefined;
  }
  const kept: ErrorFrame[] = [];
  for (const entry of (frames as unknown[]).slice(0, MAX_COLLECTED_ERROR_FRAMES)) {
    const frame = parseFrame(entry);
    if (frame === undefined) {
      return undefined;
    }
    kept.push(frame);
  }
  return {
    type: 'error',
    pid: pid as number,
    timestamp: timestamp as number,
    origin: origin as ErrorRecord['origin'],
    class: cut(className),
    ...(causes.length === 0 ? {} : { causes }),
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message: cut(message) }),
    ...(traceId === undefined ? {} : { traceId }),
    ...(route === undefined ? {} : { route: cut(route) }),
    frames: kept,
  };
}
