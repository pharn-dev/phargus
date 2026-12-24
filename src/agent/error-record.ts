// The `error` NDJSON line: what the agent records about an error, built from the error value alone.
// Pure functions with fixed bounds, so a caller that records handled errors, a collector that
// symbolizes frames and a signature built from class and frames can share them.

/** Discriminator on an error line. */
export const ERROR_RECORD_TYPE = 'error';

/**
 * How the error reached the agent: `uncaught` (an exception no handler caught), `rejection` (a
 * promise rejection nobody handled) or `handled` (an error the application caught and passed to
 * `captureError`).
 */
export type ErrorOrigin = 'uncaught' | 'rejection' | 'handled';

/**
 * One parsed stack frame. `line` and `column` are 1-based; `function` is absent when unnamed.
 *
 * The agent writes `file`, `line`, `column` and `function` only. A collector that symbolizes errors
 * (CORE-523) sets the rest, and then `file`, `line` and `column` name the source position when the
 * frame was mapped through a source map, or the built position, kept as written, when it was not.
 */
export type ErrorFrame = {
  file: string;
  line: number;
  column: number;
  function?: string;
  /**
   * Whether the frame is the app's own code: its file lies inside the repository root and not under
   * a `node_modules` directory. Absent when the frame was not symbolized.
   */
  inApp?: boolean;
  /** `file` relative to the repository root, `/`-separated; present only when `inApp` is true. */
  path?: string;
  /** The frame could not be mapped to a source position: `file`, `line` and `column` are built. */
  unmapped?: true;
};

/** An error line as the agent writes it. */
export type ErrorRecord = {
  type: typeof ERROR_RECORD_TYPE;
  /** The writer's integer `process.pid`. */
  pid: number;
  /** Epoch milliseconds. */
  timestamp: number;
  origin: ErrorOrigin;
  /** The constructor's name (`TypeError`, a subclass's name), or the `typeof` of a non-object. */
  class: string;
  /**
   * The class names of the errors behind this one, nearest first, at most MAX_ERROR_CAUSES: each
   * link is an error's `cause`, or the first of an `AggregateError`'s `errors`. Absent without one.
   */
  causes?: string[];
  /** The error's own `code`, only when it is a string of letters, digits and `_`. */
  code?: string;
  /** The message, cut to MAX_ERROR_MESSAGE_LENGTH; written only when error messages are on. */
  message?: string;
  /** The trace id of the request in progress when the error was recorded. */
  traceId?: string;
  /**
   * The template of the route that request matched (`/users/:id`), at most 256 characters. Set only
   * when a framework integration recorded one.
   */
  route?: string;
  /** At most MAX_ERROR_FRAMES frames, innermost first. */
  frames: ErrorFrame[];
  /**
   * Never written by the agent: the collector sets it from the process's header line, so a stored
   * error names the commit its process ran.
   */
  commit?: string;
};

/** Frames kept from one stack. */
export const MAX_ERROR_FRAMES = 32;

/** Longest stack line read as a frame, in UTF-16 code units; a longer line is skipped. */
export const MAX_FRAME_LINE_LENGTH = 2048;

/** How far into a stack string frames are searched for, in UTF-16 code units. */
export const MAX_STACK_SCAN_LENGTH = 4 * 1024 * 1024;

/** Longest message kept, in UTF-16 code units. */
export const MAX_ERROR_MESSAGE_LENGTH = 1024;

/** Longest class name kept, in UTF-16 code units. */
export const MAX_ERROR_CLASS_LENGTH = 128;

/** Causes kept from one error's chain. */
export const MAX_ERROR_CAUSES = 3;

/** A `code` the record keeps: letters, digits and `_`, at most 64 of them. */
export const ERROR_CODE_PATTERN = /^[A-Za-z0-9_]{1,64}$/;

const FRAME_PREFIX = '\n    at ';
const POSITION_PATTERN = /^[0-9]{1,9}$/;

/**
 * `text` cut to `max` code units. A cut is copied through a Buffer: V8 may keep a plain `slice` as a
 * view of the whole string, which would retain a long stack or message.
 */
function cut(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return Buffer.from(text.slice(0, max), 'utf16le').toString('utf16le');
}

function position(text: string): number | undefined {
  if (!POSITION_PATTERN.test(text)) {
    return undefined;
  }
  const value = Number(text);
  return value > 0 ? value : undefined;
}

/** `file:line:column` split at its last two colons, or undefined when it is not one. */
function parseLocation(location: string): Omit<ErrorFrame, 'function'> | undefined {
  const columnColon = location.lastIndexOf(':');
  const lineColon = columnColon <= 0 ? -1 : location.lastIndexOf(':', columnColon - 1);
  if (lineColon <= 0) {
    return undefined;
  }
  const line = position(location.slice(lineColon + 1, columnColon));
  const column = position(location.slice(columnColon + 1));
  if (line === undefined || column === undefined) {
    return undefined;
  }
  return { file: location.slice(0, lineColon), line, column };
}

/**
 * One V8 frame line without its `    at ` prefix: `fn (file:line:column)` or `file:line:column`.
 * A frame with no source position (`native`, `<anonymous>`, `index 0`) gives undefined.
 */
export function parseFrameLine(body: string): ErrorFrame | undefined {
  if (!body.endsWith(')')) {
    return parseLocation(body);
  }
  const open = body.indexOf(' (');
  if (open <= 0) {
    return undefined;
  }
  const location = parseLocation(body.slice(open + 2, -1));
  return location === undefined ? undefined : { ...location, function: body.slice(0, open) };
}

/**
 * The frames of a V8 stack string, innermost first: at most `maxFrames` (MAX_ERROR_FRAMES by
 * default), searched for in the first MAX_STACK_SCAN_LENGTH code units only. A frame line longer
 * than MAX_FRAME_LINE_LENGTH, or one without a source position, is skipped. The work is bounded by
 * those caps whatever the stack holds: no line is split out of the whole string.
 */
export function parseStackFrames(
  stack: string,
  maxFrames: number = MAX_ERROR_FRAMES,
): ErrorFrame[] {
  const frames: ErrorFrame[] = [];
  const cutShort = stack.length > MAX_STACK_SCAN_LENGTH;
  // Every search below runs inside `text`, so none reads past the scan bound.
  const text = cutShort ? stack.slice(0, MAX_STACK_SCAN_LENGTH) : stack;
  let at = text.indexOf(FRAME_PREFIX);
  while (at !== -1 && frames.length < maxFrames) {
    const start = at + FRAME_PREFIX.length;
    const next = text.indexOf('\n', start);
    // A last line the bound cut through is incomplete: never read as a frame.
    if (next === -1 && cutShort) {
      break;
    }
    const end = next === -1 ? text.length : next;
    if (end - start <= MAX_FRAME_LINE_LENGTH) {
      const frame = parseFrameLine(text.slice(start, end));
      if (frame !== undefined) {
        frames.push(frame);
      }
    }
    at = next === -1 ? -1 : text.indexOf(FRAME_PREFIX, next);
  }
  return frames;
}

/** Reads `key` of `value`; a getter or proxy that throws reads as undefined. */
function read(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function className(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value !== 'object' && typeof value !== 'function') {
    return typeof value;
  }
  try {
    const name: unknown = (Object.getPrototypeOf(value) as { constructor?: unknown } | null)
      ?.constructor;
    const text = typeof name === 'function' ? name.name : undefined;
    return typeof text === 'string' && text !== '' ? cut(text, MAX_ERROR_CLASS_LENGTH) : 'Object';
  } catch {
    return 'Object';
  }
}

function isObject(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/**
 * The error behind `value`: its `cause`, else the first of an `AggregateError`'s `errors`. Matched by
 * `name`, not by class: an aggregate that crossed a worker or realm boundary is another class here.
 */
function nextCause(value: unknown): unknown {
  if (!isObject(value)) {
    return undefined;
  }
  const cause = read(value, 'cause') ?? undefined;
  if (cause !== undefined || read(value, 'name') !== 'AggregateError') {
    return cause;
  }
  const errors = read(value, 'errors');
  return isObject(errors) ? (read(errors, '0') ?? undefined) : undefined;
}

/** The class names along `value`'s cause chain, up to MAX_ERROR_CAUSES or a value already seen. */
function causeClasses(value: unknown): string[] {
  const classes: string[] = [];
  const seen = new Set<unknown>([value]);
  let cause = nextCause(value);
  while (cause !== undefined && !seen.has(cause) && classes.length < MAX_ERROR_CAUSES) {
    classes.push(className(cause));
    seen.add(cause);
    cause = nextCause(cause);
  }
  return classes;
}

export type BuildErrorRecordOptions = {
  origin: ErrorOrigin;
  pid: number;
  timestamp: number;
  /** The trace in progress, if any. */
  traceId?: string | undefined;
  /** The route template recorded for the request in progress, if any. */
  route?: string | undefined;
  /** Whether the record carries the message. Off by default: a message can hold user data. */
  includeMessage?: boolean;
};

/**
 * The error line for a thrown or rejected value of any type. Never throws: a property that cannot
 * be read is left out. Reads `constructor`, `code`, `stack`, `cause`, `name`, `errors` and, only with
 * `includeMessage`, `message`; of a cause only its class name is kept. Never calls
 * `Error.prepareStackTrace` or anything else on the value.
 */
export function buildErrorRecord(value: unknown, options: BuildErrorRecordOptions): ErrorRecord {
  const code = isObject(value) ? read(value, 'code') : undefined;
  const message =
    options.includeMessage !== true ? undefined : isObject(value) ? read(value, 'message') : value;
  const stack = isObject(value) ? read(value, 'stack') : undefined;
  const causes = causeClasses(value);
  return {
    type: ERROR_RECORD_TYPE,
    pid: options.pid,
    timestamp: options.timestamp,
    origin: options.origin,
    class: className(value),
    ...(causes.length === 0 ? {} : { causes }),
    ...(typeof code === 'string' && ERROR_CODE_PATTERN.test(code) ? { code } : {}),
    ...(typeof message === 'string' ? { message: cut(message, MAX_ERROR_MESSAGE_LENGTH) } : {}),
    ...(options.traceId === undefined ? {} : { traceId: options.traceId }),
    ...(options.route === undefined ? {} : { route: options.route }),
    frames: typeof stack === 'string' ? parseStackFrames(stack) : [],
  };
}

export function isErrorRecord(value: unknown): value is ErrorRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === ERROR_RECORD_TYPE
  );
}
