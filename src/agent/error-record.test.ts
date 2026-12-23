import { describe, expect, it } from 'vitest';
import {
  buildErrorRecord,
  MAX_ERROR_CLASS_LENGTH,
  MAX_ERROR_FRAMES,
  MAX_ERROR_MESSAGE_LENGTH,
  MAX_FRAME_LINE_LENGTH,
  MAX_STACK_SCAN_LENGTH,
  parseFrameLine,
  parseStackFrames,
} from './error-record.js';
import { encodeNdjsonLine } from './ndjson-exporter.js';

const BASE = { origin: 'uncaught', pid: 4242, timestamp: 1_800_000_000_000 } as const;

/** A V8-shaped stack: a header line, then `count` frames `fnN (/app/file.js:N:M)`. */
function stackOf(count: number, header = 'Error: boom'): string {
  const lines = [header];
  for (let i = 1; i <= count; i += 1) {
    lines.push(`    at fn${String(i)} (/app/file.js:${String(i)}:${String(i + 1)})`);
  }
  return lines.join('\n');
}

describe('parseFrameLine', () => {
  it('reads a named frame, an anonymous frame and the prefixes V8 puts on function names', () => {
    expect(parseFrameLine('handler (/srv/app.js:10:5)')).toEqual({
      file: '/srv/app.js',
      line: 10,
      column: 5,
      function: 'handler',
    });
    expect(parseFrameLine('file:///srv/app.mjs:3:7')).toEqual({
      file: 'file:///srv/app.mjs',
      line: 3,
      column: 7,
    });
    expect(parseFrameLine('async Promise.all (index 0)')).toBeUndefined();
    expect(parseFrameLine('new Foo (C:\\app\\foo.js:1:2)')).toEqual({
      file: 'C:\\app\\foo.js',
      line: 1,
      column: 2,
      function: 'new Foo',
    });
    expect(parseFrameLine('Object.<anonymous> [as run] (node:internal/x:4:9)')).toEqual({
      file: 'node:internal/x',
      line: 4,
      column: 9,
      function: 'Object.<anonymous> [as run]',
    });
  });

  it('gives undefined for a frame without a source position', () => {
    expect(parseFrameLine('Array.map (native)')).toBeUndefined();
    expect(parseFrameLine('<anonymous>')).toBeUndefined();
    expect(parseFrameLine('fn (/app.js:0:1)')).toBeUndefined();
    expect(parseFrameLine('fn (/app.js:x:1)')).toBeUndefined();
    expect(parseFrameLine(':1:2')).toBeUndefined();
    expect(parseFrameLine('(/app.js:1:2)')).toBeUndefined();
  });
});

describe('parseStackFrames', () => {
  it('returns the frames innermost first and skips the header and positionless frames', () => {
    const stack = [
      'TypeError: x is not a function',
      '    at inner (/app/a.js:1:2)',
      '    at Array.forEach (<anonymous>)',
      '    at /app/b.js:3:4',
    ].join('\n');
    expect(parseStackFrames(stack)).toEqual([
      { file: '/app/a.js', line: 1, column: 2, function: 'inner' },
      { file: '/app/b.js', line: 3, column: 4 },
    ]);
  });

  it('a stack of 10,000 frames gives the first MAX_ERROR_FRAMES frames', () => {
    const frames = parseStackFrames(stackOf(10_000));
    expect(frames).toHaveLength(MAX_ERROR_FRAMES);
    expect(frames[0]).toEqual({ file: '/app/file.js', line: 1, column: 2, function: 'fn1' });
    expect(frames[MAX_ERROR_FRAMES - 1]?.function).toBe(`fn${String(MAX_ERROR_FRAMES)}`);
  });

  it('a 1 MiB frame line is skipped, and frames after a 1 MiB header line are still found', () => {
    const huge = 'x'.repeat(1024 * 1024);
    const stack = [
      `Error: ${huge}`,
      `    at ${huge} (/app/a.js:1:2)`,
      '    at ok (/app/b.js:3:4)',
    ].join('\n');
    expect(parseStackFrames(stack)).toEqual([
      { file: '/app/b.js', line: 3, column: 4, function: 'ok' },
    ]);
    const longest = `    at ${'f'.repeat(MAX_FRAME_LINE_LENGTH - 20)} (/a.js:1:2)`;
    expect(parseStackFrames(`Error\n${longest}`)).toHaveLength(1);
  });

  it('searches only the first MAX_STACK_SCAN_LENGTH code units', () => {
    const stack = `Error: ${'y'.repeat(MAX_STACK_SCAN_LENGTH)}\n    at late (/app/c.js:1:1)`;
    expect(parseStackFrames(stack)).toEqual([]);
    // The bound cuts the frame line after `/app/c.js:1`: the cut line is not read as line 1.
    const frame = '\n    at fn (/app/c.js:12:3)';
    const header = `Error: ${'y'.repeat(MAX_STACK_SCAN_LENGTH - 7 - frame.length + 4)}`;
    expect(`${header}${frame}`.slice(0, MAX_STACK_SCAN_LENGTH).endsWith('/app/c.js:1')).toBe(true);
    expect(parseStackFrames(`${header}${frame}`)).toEqual([]);
  });

  it('takes a smaller frame cap', () => {
    expect(parseStackFrames(stackOf(5), 2)).toHaveLength(2);
  });
});

describe('buildErrorRecord', () => {
  it('records class, code, origin, trace id and frames, and leaves the message out by default', () => {
    const error = Object.assign(new TypeError('card 4111 declined'), { code: 'ERR_DECLINED' });
    error.stack = stackOf(2, 'TypeError: card 4111 declined');
    const record = buildErrorRecord(error, { ...BASE, traceId: 'a'.repeat(32) });
    expect(record).toEqual({
      type: 'error',
      pid: 4242,
      timestamp: 1_800_000_000_000,
      origin: 'uncaught',
      class: 'TypeError',
      code: 'ERR_DECLINED',
      traceId: 'a'.repeat(32),
      frames: [
        { file: '/app/file.js', line: 1, column: 2, function: 'fn1' },
        { file: '/app/file.js', line: 2, column: 3, function: 'fn2' },
      ],
    });
    expect(encodeNdjsonLine(record)).not.toContain('4111');
  });

  it('writes the route after the trace id when one was recorded, and no route key otherwise', () => {
    const traceId = 'a'.repeat(32);
    const record = buildErrorRecord(new Error('x'), { ...BASE, traceId, route: '/users/:id' });
    expect(record.route).toBe('/users/:id');
    expect(Object.keys(record).slice(-3)).toEqual(['traceId', 'route', 'frames']);
    expect(buildErrorRecord(new Error('x'), { ...BASE, traceId })).not.toHaveProperty('route');
  });

  it('adds the message, cut to MAX_ERROR_MESSAGE_LENGTH, only when asked', () => {
    const long = new Error('m'.repeat(MAX_ERROR_MESSAGE_LENGTH + 10));
    const record = buildErrorRecord(long, { ...BASE, includeMessage: true });
    expect(record.message).toBe('m'.repeat(MAX_ERROR_MESSAGE_LENGTH));
    expect(buildErrorRecord('plain text', { ...BASE, includeMessage: true }).message).toBe(
      'plain text',
    );
    expect(buildErrorRecord(new Error('hidden'), BASE).message).toBeUndefined();
  });

  it('names a subclass by its constructor and keeps a code only when it is letters, digits and _', () => {
    class PaymentError extends Error {}
    expect(buildErrorRecord(new PaymentError('x'), BASE).class).toBe('PaymentError');
    for (const code of ['E 1', 'ERR-1', '', 'x'.repeat(65), 42]) {
      const error = Object.assign(new Error('x'), { code });
      expect(buildErrorRecord(error, BASE).code).toBeUndefined();
    }
    expect(buildErrorRecord(Object.assign(new Error('x'), { code: 'ENOENT' }), BASE).code).toBe(
      'ENOENT',
    );
  });

  it('records a thrown non-error by its type, with no frames', () => {
    expect(buildErrorRecord('text', BASE)).toMatchObject({ class: 'string', frames: [] });
    expect(buildErrorRecord(42, BASE).class).toBe('number');
    expect(buildErrorRecord(null, BASE).class).toBe('null');
    expect(buildErrorRecord(undefined, BASE).class).toBe('undefined');
    expect(buildErrorRecord(Object.create(null), BASE).class).toBe('Object');
    expect(buildErrorRecord({ stack: 42 }, BASE)).toMatchObject({ class: 'Object', frames: [] });
  });

  it('never throws on a value whose properties throw, and cuts a long class name', () => {
    const hostile = new Proxy(
      {},
      {
        get(): never {
          throw new Error('no');
        },
        getPrototypeOf(): never {
          throw new Error('no');
        },
      },
    );
    expect(buildErrorRecord(hostile, { ...BASE, includeMessage: true })).toEqual({
      type: 'error',
      pid: 4242,
      timestamp: 1_800_000_000_000,
      origin: 'uncaught',
      class: 'Object',
      frames: [],
    });
    const Named = { [`N${'n'.repeat(500)}`]: class {} };
    const instance = new (Object.values(Named)[0] as new () => object)();
    expect(buildErrorRecord(instance, BASE).class).toHaveLength(MAX_ERROR_CLASS_LENGTH);
  });

  it('does not call Error.prepareStackTrace or replace it', () => {
    const before = Error.prepareStackTrace;
    buildErrorRecord(new Error('x'), BASE);
    expect(Error.prepareStackTrace).toBe(before);
  });
});
