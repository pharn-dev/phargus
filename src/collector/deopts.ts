import { createDeoptParser } from '../agent/deopt-parser.js';

/** Functions a closed window lists: the top ones by count. */
export const MAX_WINDOW_DEOPTS = 5;

/**
 * Distinct function names one tally tracks. A deopt of a new function arriving once the map is full
 * counts in `count` and `dropped` only, so memory stays bounded whatever the input holds.
 */
export const MAX_TRACKED_DEOPTS = 64;

/** Longest function name or reason kept, in UTF-16 code units; longer ones are cut. */
export const MAX_DEOPT_STRING_LENGTH = 256;

const BAILOUT_START = '[bailout (';

/**
 * One V8 `--trace-deopt` bailout line, as the decoder hands it to the collector. It is a class so
 * that `instanceof` recognises it: `JSON.parse` never builds one, so no JSON line can pass for it.
 */
export class DeoptLine {
  /** The deoptimized function; undefined for a bailout line the parser could not read. */
  readonly name: string | undefined;
  readonly reason: string;

  constructor(name?: string, reason = '') {
    this.name = name;
    this.reason = reason;
  }
}

/**
 * The deoptimizations a window received. `count` is every bailout line. `dropped` is how many of
 * them are credited to no function: MAX_TRACKED_DEOPTS names were already tracked, or the line could
 * not be read. `functions` holds the top MAX_WINDOW_DEOPTS, each with its latest `reason`.
 */
export type WindowDeopts = {
  count: number;
  dropped: number;
  functions: { name: string; count: number; reason: string }[];
};

/** The open, mutable tally; `functions` holds at most MAX_TRACKED_DEOPTS entries. */
export type DeoptTally = {
  count: number;
  dropped: number;
  functions: Map<string, { count: number; reason: string }>;
};

function increment(n: number): number {
  return n >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : n + 1;
}

/**
 * `text` cut to MAX_DEOPT_STRING_LENGTH and always copied through a Buffer, short or not: the parser
 * returns slices, and V8 may keep a slice as a view of the whole line, which a stored window would
 * then retain.
 */
function copy(text: string): string {
  return Buffer.from(text.slice(0, MAX_DEOPT_STRING_LENGTH), 'utf16le').toString('utf16le');
}

/**
 * The deopt a stdout line reports, or undefined when the line is not a bailout headline. Only
 * bailouts count: a `[marking dependent code` line means V8 is discarding optimized code, and V8
 * prints a bailout for it later only if the function was running (docs/LIMITS.md, section 3). The
 * parser is made for this one line, so its unbounded `counts()` never grows.
 */
export function parseDeoptLine(text: string): DeoptLine | undefined {
  if (!text.startsWith(BAILOUT_START)) {
    return undefined;
  }
  const parser = createDeoptParser({ maxEvents: 1 });
  parser.push(text);
  const event = parser.events()[0];
  return event === undefined
    ? new DeoptLine()
    : new DeoptLine(copy(event.functionName), copy(event.reason));
}

export function openDeopts(): DeoptTally {
  return { count: 0, dropped: 0, functions: new Map() };
}

export function addDeopt(tally: DeoptTally, line: DeoptLine): void {
  tally.count = increment(tally.count);
  const { name, reason } = line;
  const known = name === undefined ? undefined : tally.functions.get(name);
  if (known !== undefined) {
    known.count = increment(known.count);
    known.reason = reason;
  } else if (name !== undefined && tally.functions.size < MAX_TRACKED_DEOPTS) {
    tally.functions.set(name, { count: 1, reason });
  } else {
    tally.dropped = increment(tally.dropped);
  }
}

/** The tally as a window lists it: the top MAX_WINDOW_DEOPTS functions by count, then name. */
export function closeDeopts(tally: DeoptTally): WindowDeopts {
  const functions = [...tally.functions.entries()]
    .map(([name, { count, reason }]) => ({ name, count, reason }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, MAX_WINDOW_DEOPTS);
  return { count: tally.count, dropped: tally.dropped, functions };
}
