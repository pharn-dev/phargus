import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ErrorFrame } from '../agent/error-record.js';
import { createCollector, type SymbolizeErrorFrames } from './index.js';
import { MAX_PENDING_SYMBOLIZATIONS } from './error-symbolization.js';
import { parseWindowLine, serializeWindow } from './window-codec.js';

// CORE-523: the collector symbolizes error frames through an injected function, off its stream
// pipeline: a slow symbolizer never holds windows back, and a failing one never loses the error.

const NOW = 1_700_000_000_000;
const AGENT_FRAME: ErrorFrame = { file: '/app/dist/a.js', line: 3, column: 9, function: 'handler' };
const SOURCE_FRAME: ErrorFrame = {
  file: '/app/src/a.ts',
  line: 12,
  column: 5,
  function: 'handler',
  inApp: true,
  path: 'src/a.ts',
};

function sample(timestamp: number): Record<string, unknown> {
  return {
    timestamp,
    pid: 7,
    eventLoop: { min: 1, max: 2, mean: 1, p50: 1, p99: 2 },
    memory: { heapUsed: 10, heapTotal: 20, rss: 30, external: 0, arrayBuffers: 0 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
  };
}

function error(timestamp: number): Record<string, unknown> {
  return {
    type: 'error',
    pid: 7,
    timestamp,
    origin: 'uncaught',
    class: 'TypeError',
    frames: [AGENT_FRAME],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('collector — error frame symbolization', () => {
  it('replaces the frames with what the symbolizer returns and counts it', async () => {
    const symbolize: SymbolizeErrorFrames = () => Promise.resolve([SOURCE_FRAME]);
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      symbolizeErrorFrames: symbolize,
    });
    await collector.consume(Readable.from([sample(NOW), error(NOW + 10)]));
    const [window] = collector.windows.snapshot();
    expect(window?.errors?.items[0]?.frames).toEqual([SOURCE_FRAME]);
    expect(collector.symbolization).toEqual({ symbolized: 1, failed: 0, skipped: 0 });
  });

  it('is off without a symbolizer: frames stay as the agent wrote them', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    await collector.consume(Readable.from([error(NOW)]));
    expect(collector.windows.snapshot()[0]?.errors?.items[0]?.frames).toEqual([AGENT_FRAME]);
    expect(collector.symbolization).toBeUndefined();
  });

  it('rejects a symbolizer that is not a function', () => {
    expect(() =>
      createCollector({
        windowMs: 1000,
        capacity: 10,
        symbolizeErrorFrames: 'yes' as unknown as SymbolizeErrorFrames,
      }),
    ).toThrow(TypeError);
  });

  it('never blocks the pipeline: windows after the error close while the symbolizer is pending', async () => {
    let release: (frames: ErrorFrame[]) => void = () => undefined;
    const symbolize: SymbolizeErrorFrames = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      symbolizeErrorFrames: symbolize,
    });
    const input = new PassThrough({ objectMode: true });
    const consumed = collector.consume(input);
    input.write(sample(NOW));
    input.write(error(NOW + 10));
    input.write(sample(NOW + 1000));
    input.write(sample(NOW + 2000));
    await vi.waitFor(() => {
      expect(collector.windows.snapshot()).toHaveLength(2);
    });
    // Neither closed window waited for the pending error.
    expect(collector.windows.snapshot().every((window) => window.errors === undefined)).toBe(true);
    release([SOURCE_FRAME]);
    input.end();
    await consumed;
    // The error lands, symbolized, in the window open when its frames came back.
    const withErrors = collector.windows.snapshot().filter((window) => window.errors !== undefined);
    expect(withErrors).toHaveLength(1);
    expect(withErrors[0]?.errors?.items[0]?.frames).toEqual([SOURCE_FRAME]);
  });

  it('keeps the error with the agent frames when the symbolizer rejects, counts and warns', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const symbolize: SymbolizeErrorFrames = () => Promise.reject(new Error('worker crashed'));
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      symbolizeErrorFrames: symbolize,
    });
    await collector.consume(Readable.from([error(NOW), error(NOW + 1)]));
    const errors = collector.windows.snapshot()[0]?.errors;
    expect(errors?.count).toBe(2);
    expect(errors?.items.map((item) => item.frames)).toEqual([[AGENT_FRAME], [AGENT_FRAME]]);
    expect(collector.symbolization).toEqual({ symbolized: 0, failed: 2, skipped: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/symboliz.*worker crashed/);
  });

  it('treats a symbolizer that throws or returns the wrong shape as a failure', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const replies: (() => Promise<ErrorFrame[]>)[] = [
      () => {
        throw new Error('sync throw');
      },
      () => Promise.resolve([] as ErrorFrame[]),
      () => Promise.resolve([{ ...SOURCE_FRAME, line: 0 }]),
      () => Promise.resolve([{ ...SOURCE_FRAME, path: '/abs/a.ts' }]),
      () => Promise.resolve([{ ...SOURCE_FRAME, path: '../a.ts' }]),
      () => Promise.resolve([{ ...SOURCE_FRAME, inApp: false }]),
      () => Promise.resolve([{ ...SOURCE_FRAME, unmapped: 'yes' } as unknown as ErrorFrame]),
    ];
    let call = 0;
    const symbolize: SymbolizeErrorFrames = () =>
      (replies[call++] as () => Promise<ErrorFrame[]>)();
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      symbolizeErrorFrames: symbolize,
    });
    await collector.consume(Readable.from(replies.map((_, index) => error(NOW + index))));
    const items = collector.windows.snapshot()[0]?.errors?.items ?? [];
    expect(items).toHaveLength(replies.length);
    for (const item of items) expect(item.frames).toEqual([AGENT_FRAME]);
    expect(collector.symbolization?.failed).toBe(replies.length);
  });

  it('passes errors through unsymbolized past the pending bound, counted as skipped', async () => {
    const pending: ((frames: ErrorFrame[]) => void)[] = [];
    const symbolize: SymbolizeErrorFrames = () =>
      new Promise((resolve) => {
        pending.push(resolve);
      });
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      symbolizeErrorFrames: symbolize,
    });
    const input = new PassThrough({ objectMode: true });
    const consumed = collector.consume(input);
    const total = MAX_PENDING_SYMBOLIZATIONS + 3;
    for (let index = 0; index < total; index += 1) input.write(error(NOW + index));
    await vi.waitFor(() => {
      expect(collector.symbolization?.skipped).toBe(3);
    });
    input.end();
    for (const resolve of pending) resolve([SOURCE_FRAME]);
    await consumed;
    expect(collector.windows.snapshot()[0]?.errors?.count).toBe(total);
    expect(collector.symbolization).toEqual({
      symbolized: MAX_PENDING_SYMBOLIZATIONS,
      failed: 0,
      skipped: 3,
    });
  });

  it('a persisted window keeps the symbolized frame fields; a forged one is refused', async () => {
    const outside: ErrorFrame = { ...AGENT_FRAME, inApp: false, unmapped: true };
    const replies = [[SOURCE_FRAME], [outside]];
    let call = 0;
    const symbolize: SymbolizeErrorFrames = () => Promise.resolve(replies[call++] ?? []);
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      symbolizeErrorFrames: symbolize,
    });
    await collector.consume(Readable.from([sample(NOW), error(NOW + 1), error(NOW + 2)]));
    const [window] = collector.windows.snapshot();
    expect(window).toBeDefined();
    const line = serializeWindow(window as NonNullable<typeof window>);
    const parsed = parseWindowLine(line);
    expect(parsed?.errors?.items.map((item) => item.frames)).toEqual(replies);

    const forged = [
      line.replace('"path":"src/a.ts"', '"path":"/etc/passwd"'),
      line.replace('"path":"src/a.ts"', '"path":"../a.ts"'),
      line.replace('"inApp":false', '"inApp":false,"path":"dist/a.js"'),
      line.replace('"unmapped":true', '"unmapped":1'),
      line.replace('"inApp":true', '"inApp":"yes"'),
    ];
    for (const text of forged) {
      expect(text).not.toBe(line);
      expect(parseWindowLine(text)).toBeUndefined();
    }
  });
});
