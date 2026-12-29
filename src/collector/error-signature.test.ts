import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { ErrorFrame } from '../agent/error-record.js';
import { createCollector, errorSignature, groupErrors } from './index.js';
import {
  ERROR_SIGNATURE_PATTERN,
  ERROR_SIGNATURE_VERSION,
  SIGNATURE_FRAME_COUNT,
} from './error-signature.js';
import { parseWindowLine, serializeWindow } from './window-codec.js';

const NOW = 1_700_000_000_000;

/** An in-app frame as a symbolizing collector leaves it. */
function app(path: string, fn: string | undefined, line = 10, column = 5): ErrorFrame {
  return {
    file: `/srv/app/${path}`,
    line,
    column,
    ...(fn === undefined ? {} : { function: fn }),
    inApp: true,
    path,
  };
}

/** A frame outside the app: Node's own code or a dependency. */
function outside(file: string, fn: string): ErrorFrame {
  return { file, line: 1, column: 1, function: fn, inApp: false };
}

const HANDLER_FRAMES: ErrorFrame[] = [
  outside('node:internal/process/task_queues', 'processTicksAndRejections'),
  app('src/orders/total.ts', 'computeTotal', 41, 11),
  app('src/orders/handler.ts', 'handleOrder', 18, 3),
  outside('/srv/app/node_modules/express/lib/router/layer.js', 'Layer.handle'),
  app('src/server.ts', 'route', 7, 9),
];

/** The documented v1 algorithm, written out independently, as another program would recompute it. */
function expectedV1(className: string, pairs: [string, string][]): string {
  const input = [className, ...pairs.flat()].join('\u0000');
  return `v1:${createHash('sha256').update(input, 'utf8').digest('hex')}`;
}

describe('error signature — survives a deploy (CORE-526)', () => {
  it('AC1: an error keeps its signature after a commit adds ten lines above it', () => {
    const before = errorSignature({ class: 'TypeError', frames: HANDLER_FRAMES });
    const shifted = HANDLER_FRAMES.map((frame) =>
      frame.inApp === true ? { ...frame, line: frame.line + 10, column: frame.column + 2 } : frame,
    );
    const after = errorSignature({ class: 'TypeError', frames: shifted });
    expect(after.signature).toBe(before.signature);
    expect(before.unstable).toBe(false);
    expect(before.flags).toEqual([]);
  });

  it('AC2: the same error after a rename of its function gets a new signature', () => {
    const before = errorSignature({ class: 'TypeError', frames: HANDLER_FRAMES });
    const renamed = HANDLER_FRAMES.map((frame) =>
      frame.function === 'computeTotal' ? { ...frame, function: 'sumOrder' } : frame,
    );
    expect(errorSignature({ class: 'TypeError', frames: renamed }).signature).not.toBe(
      before.signature,
    );
  });

  it('AC3: two errors of the same class thrown from two functions get two signatures', () => {
    const fromTotal = errorSignature({
      class: 'RangeError',
      frames: [app('src/orders/total.ts', 'computeTotal')],
    });
    const fromTax = errorSignature({
      class: 'RangeError',
      frames: [app('src/orders/total.ts', 'computeTax')],
    });
    expect(fromTotal.signature).not.toBe(fromTax.signature);
  });

  it('AC4: an error with only unmapped frames is flagged unstable', () => {
    const frames: ErrorFrame[] = [
      {
        file: '/srv/app/dist/main.js',
        line: 1,
        column: 8812,
        function: 'a',
        inApp: true,
        path: 'dist/main.js',
        unmapped: true,
      },
      {
        file: '/srv/app/dist/main.js',
        line: 1,
        column: 391,
        function: 'b',
        inApp: true,
        path: 'dist/main.js',
        unmapped: true,
      },
    ];
    const result = errorSignature({ class: 'Error', frames });
    expect(result.unstable).toBe(true);
    expect(result.flags).toContain('unmapped');
  });
});

describe('error signature — the v1 algorithm', () => {
  it('is the version prefix and the sha256 of the class and the top in-app frames, NUL-joined', () => {
    const result = errorSignature({ class: 'TypeError', frames: HANDLER_FRAMES });
    expect(ERROR_SIGNATURE_VERSION).toBe('v1');
    expect(SIGNATURE_FRAME_COUNT).toBe(3);
    expect(result.signature).toMatch(ERROR_SIGNATURE_PATTERN);
    expect(result.signature).toBe(
      expectedV1('TypeError', [
        ['src/orders/total.ts', 'computeTotal'],
        ['src/orders/handler.ts', 'handleOrder'],
        ['src/server.ts', 'route'],
      ]),
    );
  });

  it('ignores the message, the code, lines, columns and frames past the third in-app one', () => {
    const base = errorSignature({ class: 'TypeError', frames: HANDLER_FRAMES });
    const deeper = [...HANDLER_FRAMES, app('src/main.ts', 'start')];
    const record = { class: 'TypeError', code: 'ERR_X', message: 'boom 42', frames: deeper };
    expect(errorSignature(record).signature).toBe(base.signature);
  });

  it('changes with the class and with the file', () => {
    const base = errorSignature({ class: 'TypeError', frames: HANDLER_FRAMES }).signature;
    expect(errorSignature({ class: 'Error', frames: HANDLER_FRAMES }).signature).not.toBe(base);
    const moved = HANDLER_FRAMES.map((frame) =>
      frame.path === 'src/server.ts' ? { ...frame, path: 'src/app.ts' } : frame,
    );
    expect(errorSignature({ class: 'TypeError', frames: moved }).signature).not.toBe(base);
  });

  it('flags an anonymous in-app function and hashes it as an empty name', () => {
    const result = errorSignature({ class: 'Error', frames: [app('src/a.ts', undefined)] });
    expect(result.flags).toEqual(['anonymous']);
    expect(result.unstable).toBe(true);
    expect(result.signature).toBe(expectedV1('Error', [['src/a.ts', '']]));
  });

  it('without in-app frames falls back to file basename and function of non-Node, non-dependency frames', () => {
    const frames: ErrorFrame[] = [
      { file: 'node:internal/timers', line: 1, column: 1, function: 'listOnTimeout' },
      { file: '/home/me/app/node_modules/pg/lib/client.js', line: 2, column: 2, function: 'query' },
      { file: '/home/me/app/src/db.js', line: 30, column: 4, function: 'load' },
      { file: 'file:///home/me/app/src/index.js', line: 5, column: 1, function: 'main' },
    ];
    const result = errorSignature({ class: 'Error', frames });
    expect(result.flags).toEqual(['no-in-app-frames']);
    expect(result.unstable).toBe(true);
    expect(result.signature).toBe(
      expectedV1('Error', [
        ['db.js', 'load'],
        ['index.js', 'main'],
      ]),
    );
    // The fallback ignores the directory, so the same error from another checkout groups locally.
    const elsewhere = frames.map((frame) => ({
      ...frame,
      file: frame.file.replace('/home/me/app', '/opt/build'),
    }));
    expect(errorSignature({ class: 'Error', frames: elsewhere }).signature).toBe(result.signature);
  });

  it('with no usable frame at all is the class alone, flagged', () => {
    const result = errorSignature({
      class: 'Error',
      frames: [outside('node:fs', 'readFileSync')],
    });
    expect(result).toEqual({
      signature: expectedV1('Error', []),
      flags: ['no-in-app-frames'],
      unstable: true,
    });
  });
});

describe('groupErrors', () => {
  it('groups by signature with count, first and last seen, in order of first appearance', () => {
    const a = { class: 'TypeError', frames: HANDLER_FRAMES };
    const b = { class: 'Error', frames: [app('src/a.ts', undefined)] };
    const groups = groupErrors([
      { ...a, timestamp: NOW + 5 },
      { ...b, timestamp: NOW + 7 },
      { ...a, timestamp: NOW + 1 },
      { ...a, timestamp: NOW + 9 },
    ]);
    expect(groups).toEqual([
      {
        signature: errorSignature(a).signature,
        class: 'TypeError',
        count: 3,
        firstSeen: NOW + 1,
        lastSeen: NOW + 9,
        signatureFlags: [],
        unstable: false,
      },
      {
        signature: errorSignature(b).signature,
        class: 'Error',
        count: 1,
        firstSeen: NOW + 7,
        lastSeen: NOW + 7,
        signatureFlags: ['anonymous'],
        unstable: true,
      },
    ]);
    expect(groupErrors([])).toEqual([]);
  });
});

describe('collector — each listed error carries its signature', () => {
  const sample = {
    timestamp: NOW,
    pid: 7,
    eventLoop: { min: 1, max: 2, mean: 1, p50: 1, p99: 2 },
    memory: { heapUsed: 10, heapTotal: 20, rss: 30, external: 0, arrayBuffers: 0 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
  };
  const agentFrames = [
    { file: '/srv/app/dist/total.js', line: 3, column: 9, function: 'computeTotal' },
    { file: 'node:internal/process/task_queues', line: 95, column: 5, function: 'processTicks' },
  ];
  const error = {
    type: 'error',
    pid: 7,
    timestamp: NOW + 10,
    origin: 'uncaught',
    class: 'TypeError',
    frames: agentFrames,
  };

  it('after symbolization, and again when the window is read back from disk', async () => {
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      symbolizeErrorFrames: (frames) =>
        Promise.resolve(
          frames.map((frame) =>
            frame.file.startsWith('/srv/app/')
              ? {
                  ...frame,
                  file: '/srv/app/src/total.ts',
                  line: 40,
                  inApp: true,
                  path: 'src/total.ts',
                }
              : { ...frame, inApp: false },
          ),
        ),
    });
    await collector.consume(Readable.from([sample, error]));
    const [window] = collector.windows.snapshot();
    const item = window?.errors?.items[0];
    expect(item?.signature).toBe(expectedV1('TypeError', [['src/total.ts', 'computeTotal']]));
    expect(item).not.toHaveProperty('signatureFlags');
    const restored = parseWindowLine(serializeWindow(window!));
    expect(restored?.errors?.items[0]?.signature).toBe(item?.signature);
  });

  it('without a symbolizer, flagged as the fallback', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    await collector.consume(Readable.from([sample, error]));
    const item = collector.windows.snapshot()[0]?.errors?.items[0];
    expect(item?.signature).toBe(expectedV1('TypeError', [['total.js', 'computeTotal']]));
    expect(item?.signatureFlags).toEqual(['no-in-app-frames']);
  });

  it('a handled error (captureError) gets the same signature as an uncaught one from the same place', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    const handled = { ...error, origin: 'handled', timestamp: NOW + 20 };
    await collector.consume(Readable.from([sample, error, handled]));
    const items = collector.windows.snapshot()[0]?.errors?.items ?? [];
    expect(items.map((item) => item.origin)).toEqual(['uncaught', 'handled']);
    expect(items[1]?.signature).toMatch(ERROR_SIGNATURE_PATTERN);
    expect(items[1]?.signature).toBe(items[0]?.signature);
  });
});
