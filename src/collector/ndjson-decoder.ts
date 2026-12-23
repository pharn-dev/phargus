import { Transform } from 'node:stream';
import type { TransformCallback } from 'node:stream';
import { parseDeoptLine } from './deopts.js';
import { classifyRecord } from './record-guard.js';

/** Longest accepted line, in bytes, newline excluded (1 MiB). */
export const DEFAULT_MAX_LINE_BYTES = 1_048_576;

const NEWLINE = 0x0a;

const EMPTY = Buffer.alloc(0);

/**
 * One skipped line: text that is not a JSON object, a JSON object that is not agent data (only with
 * `agentOnly`), or a line past `maxLineBytes`.
 */
export type NdjsonSkip =
  | { reason: 'invalid'; line: string }
  | { reason: 'foreign'; line: string }
  | { reason: 'oversized'; bytes: number };

export type NdjsonDecoderOptions = {
  /** Longest accepted line in bytes, newline excluded. Longer lines are dropped and counted. */
  maxLineBytes?: number;
  /** Called once per skipped line, after the counter is incremented. A throw errors the decoder. */
  onSkipped?: (skip: NdjsonSkip) => void;
  /**
   * Skip JSON objects that are not agent records (the collector's `foreign`, such as JSON logger
   * lines) here, in input order with the text lines, instead of emitting them for the collector.
   */
  agentOnly?: boolean;
  /**
   * Also emit one object per V8 `--trace-deopt` bailout line, in input order with the records, for
   * `collector.consume()` to count into windows; nothing else understands these objects. The line is
   * still skipped as text: it counts in `invalid` and reaches `onSkipped`.
   */
  deopts?: boolean;
};

/** Byte stream in, parsed objects out; counters are integers and read-only. */
export type NdjsonDecoder = Transform & {
  readonly invalid: number;
  readonly oversized: number;
  /** JSON objects skipped as not agent data; stays 0 without `agentOnly`. */
  readonly foreign: number;
};

function saturatingAdd(a: number, b: number): number {
  const sum = a + b;
  return sum > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : sum;
}

/**
 * Newline-delimited JSON decoder for a stdout the app shares with the agent.
 * Lines that are not a JSON object (plain text, truncated JSON, numbers, arrays) or that exceed
 * `maxLineBytes` are skipped and counted, never thrown. A partial line is held in one buffer of at
 * most `maxLineBytes` bytes; while that buffer grows or the finished line is joined, the old and new
 * buffers together stay at most twice `maxLineBytes`.
 * Wire it with `pipeline(input, decoder, (records) => collector.consume(records))`.
 */
export function createNdjsonDecoder(options: NdjsonDecoderOptions = {}): NdjsonDecoder {
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0) {
    throw new RangeError('maxLineBytes must be a positive safe integer');
  }
  const { onSkipped } = options;
  const agentOnly = options.agentOnly === true;
  const deopts = options.deopts === true;
  if (onSkipped !== undefined && typeof onSkipped !== 'function') {
    throw new TypeError('onSkipped must be a function');
  }

  let invalid = 0;
  let oversized = 0;
  let foreign = 0;
  // The partial line: the first `held` bytes of `partial`. `partial` doubles when a segment does not
  // fit and is never longer than maxLineBytes, so a line that trickles in byte by byte costs one
  // buffer (not one per byte) and under 2x its length in copying.
  let partial = EMPTY;
  let held = 0;
  // Set once the partial line passed maxLineBytes: bytes are only counted until the next newline.
  let discarding = false;
  let discardedBytes = 0;

  // Bound to the Transform's `push` once it exists; the line handlers above are defined first.
  let emit: (record: object) => void = () => undefined;

  const skip = (entry: NdjsonSkip): void => {
    if (entry.reason === 'invalid') {
      invalid = saturatingAdd(invalid, 1);
    } else if (entry.reason === 'foreign') {
      foreign = saturatingAdd(foreign, 1);
    } else {
      oversized = saturatingAdd(oversized, 1);
    }
    onSkipped?.(entry);
  };

  const decodeLine = (line: Buffer): void => {
    const text = line.toString('utf8');
    if (text.trim() === '') {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      const deopt = deopts ? parseDeoptLine(text) : undefined;
      if (deopt !== undefined) {
        emit(deopt);
      }
      skip({ reason: 'invalid', line: text });
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      skip({ reason: 'invalid', line: text });
      return;
    }
    if (agentOnly && classifyRecord(parsed) === 'foreign') {
      skip({ reason: 'foreign', line: text });
      return;
    }
    emit(parsed);
  };

  const resetLine = (): void => {
    partial = EMPTY;
    held = 0;
    discarding = false;
    discardedBytes = 0;
  };

  /** Bytes of a line that continues into the next chunk. */
  const holdPartial = (segment: Buffer): void => {
    if (discarding) {
      discardedBytes = saturatingAdd(discardedBytes, segment.length);
      return;
    }
    const needed = held + segment.length;
    if (needed > maxLineBytes) {
      discarding = true;
      discardedBytes = saturatingAdd(held, segment.length);
      partial = EMPTY;
      held = 0;
      return;
    }
    if (needed > partial.length) {
      const grown = Buffer.allocUnsafe(
        Math.min(maxLineBytes, Math.max(needed, partial.length * 2)),
      );
      partial.copy(grown, 0, 0, held);
      partial = grown;
    }
    // Copy: a subarray would keep the whole source chunk alive.
    segment.copy(partial, held);
    held = needed;
  };

  /** The final segment of a line, with its newline (or end of input) reached. */
  const finishLine = (segment: Buffer): void => {
    if (discarding) {
      const bytes = saturatingAdd(discardedBytes, segment.length);
      resetLine();
      skip({ reason: 'oversized', bytes });
      return;
    }
    const total = held + segment.length;
    if (total > maxLineBytes) {
      resetLine();
      skip({ reason: 'oversized', bytes: total });
      return;
    }
    const whole = held === 0 ? segment : Buffer.concat([partial.subarray(0, held), segment], total);
    resetLine();
    decodeLine(whole);
  };

  const decoder = new Transform({
    writableObjectMode: false,
    readableObjectMode: true,
    transform(chunk: Buffer | string, encoding: BufferEncoding, callback: TransformCallback): void {
      try {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
        let position = 0;
        while (position < bytes.length) {
          const newline = bytes.indexOf(NEWLINE, position);
          if (newline === -1) {
            holdPartial(bytes.subarray(position));
            break;
          }
          finishLine(bytes.subarray(position, newline));
          position = newline + 1;
        }
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    },
    flush(callback: TransformCallback): void {
      try {
        if (discarding || held > 0) {
          finishLine(Buffer.alloc(0));
        }
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
    },
  });
  emit = (record) => {
    decoder.push(record);
  };

  Object.defineProperties(decoder, {
    invalid: { get: (): number => invalid, enumerable: true },
    oversized: { get: (): number => oversized, enumerable: true },
    foreign: { get: (): number => foreign, enumerable: true },
  });
  return decoder as NdjsonDecoder;
}
