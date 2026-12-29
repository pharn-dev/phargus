import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { makeSample } from '../../test/support.js';
import {
  createCollector,
  createNdjsonDecoder,
  type AggregatedWindow,
  type ErrorFrame,
  type SymbolizeErrorFrames,
} from './index.js';
import {
  addDeopt,
  closeDeopts,
  DeoptLine,
  MAX_DEOPT_STRING_LENGTH,
  MAX_TRACKED_DEOPTS,
  openDeopts,
  parseDeoptLine,
} from './deopts.js';

const T0 = 1_700_000_000_000;
const WINDOW_MS = 1000;

function fixtureLines(name: string): string[] {
  const url = new URL(`../agent/__fixtures__/deopt/${name}`, import.meta.url);
  return readFileSync(fileURLToPath(url), 'utf8').split('\n');
}

/** A bailout headline in V8's form. */
function bailout(name: string, reason = 'not a Smi'): string {
  return (
    `[bailout (kind: deopt-eager, reason: ${reason}): begin. deoptimizing 0x30f4d4764dc9 ` +
    `<JSFunction ${name} (sfi = 0x39c162259f29)>, 0x326c8c9c2109 <Code TURBOFAN>, opt id 0]`
  );
}

const sample = (offsetMs: number): string => JSON.stringify(makeSample(T0 + offsetMs));

const error = (offsetMs: number): string =>
  JSON.stringify({
    type: 'error',
    pid: 1,
    timestamp: T0 + offsetMs,
    origin: 'uncaught',
    class: 'TypeError',
    frames: [{ file: '/app/a.js', line: 1, column: 1 }],
  });

type Run = {
  windows: AggregatedWindow[];
  invalid: number;
  skipped: string[];
  ignored: string[];
};

/** Feeds the lines through the decoder into `consume()`, as `pharn-node-diagnostics serve` does. */
async function run(
  lines: Iterable<string>,
  {
    deopts = true,
    ...collectorOptions
  }: { deopts?: boolean; symbolizeErrorFrames?: SymbolizeErrorFrames } = {},
): Promise<Run> {
  const skipped: string[] = [];
  const ignored: string[] = [];
  const collector = createCollector({
    windowMs: WINDOW_MS,
    capacity: 10,
    onIgnored: (_record, reason) => ignored.push(reason),
    ...collectorOptions,
  });
  const decoder = createNdjsonDecoder({
    deopts,
    onSkipped: (skip) => skipped.push(skip.reason === 'oversized' ? 'oversized' : skip.line),
  });
  const input = Readable.from([[...lines].map((line) => `${line}\n`).join('')]);
  await pipeline(input, decoder, (records) => collector.consume(records));
  await collector.close();
  return { windows: collector.windows.snapshot(), invalid: decoder.invalid, skipped, ignored };
}

const deoptsOf = (result: Run): (AggregatedWindow['deopts'] | undefined)[] =>
  result.windows.map((window) => window.deopts);

describe('parseDeoptLine', () => {
  const CALL = 'Insufficient type feedback for call';
  const COMPARE = 'Insufficient type feedback for compare operation';
  const LITERAL = 'Insufficient type feedback for object literal';

  it.each<[string, [name: string, reason: string][]]>([
    [
      'node22.txt',
      [
        ['add', 'not a Smi'],
        ['(anonymous)', COMPARE],
        ['(anonymous)', CALL],
        ['getX', 'wrong map'],
        ['(anonymous)', CALL],
        ['arr', 'out of bounds'],
      ],
    ],
    [
      'node24.txt',
      [
        ['(anonymous)', CALL],
        ['add', 'not a Smi'],
        ['getX', 'wrong map'],
        ['(anonymous)', CALL],
        ['arr', 'out of bounds'],
      ],
    ],
    [
      'node22-verbose.txt',
      [
        ['(anonymous)', CALL],
        ['add', 'not a Smi'],
        ['(anonymous)', COMPARE],
        ['(anonymous)', CALL],
        ['getX', 'wrong map'],
        ['(anonymous)', CALL],
        ['arr', 'out of bounds'],
      ],
    ],
    [
      'node24-verbose.txt',
      [
        ['(anonymous)', CALL],
        ['add', 'not a Smi'],
        ['(anonymous)', COMPARE],
        ['(anonymous)', LITERAL],
        ['getX', 'wrong map'],
        ['(anonymous)', CALL],
        ['arr', 'out of bounds'],
      ],
    ],
    ['lazy22-verbose.txt', [['outer', CALL]]],
    [
      'lazy24-verbose.txt',
      [
        ['(anonymous)', CALL],
        ['outer', CALL],
      ],
    ],
  ])('reads the name and reason of every bailout headline in %s', (file, expected) => {
    const read = fixtureLines(file)
      .map(parseDeoptLine)
      .filter((line) => line !== undefined)
      .map((line) => [line.name, line.reason]);
    expect(read).toEqual(expected);
  });

  it('is undefined for every line that is not a bailout headline', () => {
    const marking = fixtureLines('lazy22-verbose.txt').find((line) => line.startsWith('[marking'));
    expect(marking).toBeDefined();
    for (const line of [
      marking ?? '',
      '            ;;; deoptimize at </app/deopt.js:1:1>',
      '[bailout end. took 0.1 ms]',
      'server listening on port 3000',
      '',
    ]) {
      expect(parseDeoptLine(line), line).toBeUndefined();
    }
  });

  it('gives a DeoptLine without a name for a headline it cannot read', () => {
    const cut = bailout('add').slice(0, 60);
    const long = bailout('add').padEnd(16_385, ' ');
    for (const line of [cut, long]) {
      const parsed = parseDeoptLine(line);
      expect(parsed).toBeInstanceOf(DeoptLine);
      expect(parsed?.name).toBeUndefined();
    }
  });

  it('accepts a trailing carriage return and cuts long names and reasons to 256 characters', () => {
    expect(parseDeoptLine(`${bailout('add')}\r`)).toEqual(new DeoptLine('add', 'not a Smi'));
    const parsed = parseDeoptLine(bailout('n'.repeat(1000), 'r'.repeat(1000)));
    expect(parsed?.name).toBe('n'.repeat(MAX_DEOPT_STRING_LENGTH));
    expect(parsed?.reason).toBe('r'.repeat(MAX_DEOPT_STRING_LENGTH));
  });

  it('keeps no reference to the line it read', () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const kept: (DeoptLine | undefined)[] = [];
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 1000; i += 1) {
      // Strings of 13 characters or more: V8 copies a shorter slice anyway.
      const line = bailout(`aLongFunctionName${String(i)}`, 'Insufficient type feedback for call');
      kept.push(parseDeoptLine(line.padEnd(16_384)));
    }
    gc();
    const keptMiB = (process.memoryUsage().heapUsed - before) / 1_048_576;
    expect(kept.at(-1)?.name).toBe('aLongFunctionName999');
    // 1,000 lines of 16 KiB: about 0.2 MiB with copies, 15.6 MiB with slices.
    expect(keptMiB).toBeLessThan(4);
  });
});

describe('createNdjsonDecoder({ deopts })', () => {
  type Decoded = { emitted: string[]; invalid: number; skipped: string[] };

  async function decode(lines: string[], deopts?: boolean): Promise<Decoded> {
    const emitted: string[] = [];
    const skipped: string[] = [];
    const decoder = createNdjsonDecoder({
      ...(deopts === undefined ? {} : { deopts }),
      onSkipped: (skip) => skipped.push(skip.reason === 'oversized' ? 'oversized' : skip.line),
    });
    await pipeline(Readable.from([lines.join('\n')]), decoder, async (records) => {
      for await (const record of records as AsyncIterable<object>) {
        emitted.push(record instanceof DeoptLine ? String(record.name) : 'json');
      }
    });
    return { emitted, invalid: decoder.invalid, skipped };
  }

  const lines = [bailout('a'), sample(0), 'plain text', bailout('b'), sample(1), '[bailout ('];
  const textLines = [bailout('a'), 'plain text', bailout('b'), '[bailout ('];

  it('emits nothing for a bailout line by default', async () => {
    expect(await decode(lines)).toEqual({
      emitted: ['json', 'json'],
      invalid: 4,
      skipped: textLines,
    });
  });

  it('emits one object per bailout line in input order, and still skips the line', async () => {
    expect(await decode(lines, true)).toEqual({
      emitted: ['a', 'json', 'b', 'json', 'undefined'],
      invalid: 4,
      skipped: textLines,
    });
  });
});

describe('deopts in collector windows', () => {
  it('counts deopts into the next window to close, the first and the last window included', async () => {
    const result = await run([
      bailout('start'),
      sample(0),
      bailout('add', 'wrong map'),
      bailout('add', 'not a Smi'),
      sample(1000),
      sample(2000),
      bailout('sub'),
    ]);
    expect(result.windows).toHaveLength(3);
    expect(deoptsOf(result)).toEqual([
      {
        count: 3,
        dropped: 0,
        functions: [
          { name: 'add', count: 2, reason: 'not a Smi' },
          { name: 'start', count: 1, reason: 'not a Smi' },
        ],
      },
      undefined,
      { count: 1, dropped: 0, functions: [{ name: 'sub', count: 1, reason: 'not a Smi' }] },
    ]);
    expect(result.windows[1]).not.toHaveProperty('deopts');
    expect(result.invalid).toBe(4);
    expect(result.ignored).toEqual([]);
  });

  it('keeps a deopt that arrives beside a late sample', async () => {
    const result = await run([sample(5000), bailout('add'), sample(0), bailout('add')]);
    expect(result.windows).toHaveLength(1);
    expect(result.windows[0]?.late).toBe(1);
    expect(result.windows[0]?.deopts?.count).toBe(2);
  });

  it('opens no window for deopts alone', async () => {
    const result = await run([bailout('add'), bailout('sub')]);
    expect(result.windows).toEqual([]);
    expect(result.invalid).toBe(2);
    expect(result.ignored).toEqual([]);
  });

  it('adds no deopts key without the decoder option', async () => {
    const result = await run([bailout('add'), sample(0)], { deopts: false });
    expect(result.windows).toHaveLength(1);
    expect(result.windows[0]).not.toHaveProperty('deopts');
  });

  it('does not take a JSON object shaped like a deopt for one', async () => {
    const forged = { ...new DeoptLine('forged', 'not a Smi') };
    expect(forged).toEqual({ name: 'forged', reason: 'not a Smi' });
    const result = await run([JSON.stringify(forged), sample(0)]);
    expect(result.ignored).toEqual(['foreign']);
    expect(result.windows[0]).not.toHaveProperty('deopts');
  });

  it('counts a line it cannot read in count and dropped', async () => {
    const result = await run([bailout('add').slice(0, 60), sample(0)]);
    expect(deoptsOf(result)).toEqual([{ count: 1, dropped: 1, functions: [] }]);
  });

  it('counts deopts while the collector symbolizes error frames', async () => {
    const result = await run([bailout('add'), sample(0), error(1), bailout('add')], {
      symbolizeErrorFrames: (frames) =>
        Promise.resolve(frames.map((frame): ErrorFrame => ({ ...frame, inApp: false }))),
    });
    expect(result.windows).toHaveLength(1);
    expect(result.windows[0]?.errors?.items[0]?.frames[0]?.inApp).toBe(false);
    expect(result.windows[0]?.deopts).toEqual({
      count: 2,
      dropped: 0,
      functions: [{ name: 'add', count: 2, reason: 'not a Smi' }],
    });
    expect(result.ignored).toEqual([]);
  });

  it('puts deopts in a window that holds only errors', async () => {
    const result = await run([bailout('add'), error(0)]);
    expect(result.windows).toHaveLength(1);
    expect(result.windows[0]).toMatchObject({
      count: 0,
      errors: { count: 1 },
      deopts: {
        count: 1,
        dropped: 0,
        functions: [{ name: 'add', count: 1, reason: 'not a Smi' }],
      },
    });
  });
});

describe('deopt flood', () => {
  const FLOOD = 100_000;

  it('lists 5 functions and counts every bailout and what it dropped', async () => {
    const lines = Array.from({ length: FLOOD }, (_, i) => bailout(`fn${String(i)}`));
    const result = await run([...lines, sample(0)]);
    expect(result.windows).toHaveLength(1);
    const deopts = result.windows[0]?.deopts;
    expect(deopts?.count).toBe(FLOOD);
    expect(deopts?.dropped).toBe(FLOOD - MAX_TRACKED_DEOPTS);
    expect(deopts?.functions).toHaveLength(5);
    // About 2 s of CPU: a slow or busy machine needs more than the default 5 s.
  }, 60_000);

  it('tracks at most 64 names, and still counts a tracked one once full', () => {
    expect(MAX_TRACKED_DEOPTS).toBe(64);
    const tally = openDeopts();
    for (let i = 0; i < 1000; i += 1) {
      addDeopt(tally, new DeoptLine(`fn${String(i)}`, 'first'));
    }
    expect(tally.functions.size).toBe(64);
    addDeopt(tally, new DeoptLine('fn63', 'latest'));
    const closed = closeDeopts(tally);
    expect(closed).toMatchObject({ count: 1001, dropped: 936 });
    expect(closed.functions[0]).toEqual({ name: 'fn63', count: 2, reason: 'latest' });
    expect(closed.functions.slice(1).map((fn) => fn.name)).toEqual(['fn0', 'fn1', 'fn10', 'fn11']);
  });

  it('saturates its counters', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const tally = openDeopts();
    tally.count = max;
    tally.dropped = max;
    tally.functions.set('add', { count: max, reason: '' });
    addDeopt(tally, new DeoptLine('add', 'not a Smi'));
    addDeopt(tally, new DeoptLine());
    expect(closeDeopts(tally)).toEqual({
      count: max,
      dropped: max,
      functions: [{ name: 'add', count: max, reason: 'not a Smi' }],
    });
  });
});
