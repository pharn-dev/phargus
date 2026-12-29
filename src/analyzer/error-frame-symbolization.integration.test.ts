import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, tempDir } from '../../test/support.js';
import type { ErrorFrame, ErrorRecord } from '../agent/error-record.js';
import { createCollector } from '../collector/index.js';
import { createErrorFrameSymbolizer } from './error-frames.js';

// CORE-523: a frame names the source file and line, not the built file. The collector process
// maps every frame of an error through the analyzer's source-map worker, relative to a repository
// root, and flags what it could not map.

const CJS_AGENT = join(repoRoot, 'dist', 'cjs', 'agent', 'auto.js');
const TSC = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
const TEST_TIMEOUT_MS = 120_000;
const MIB = 1024 * 1024;

afterAll(cleanup, 60_000);

// A TypeScript app whose throw sits below erased type-only lines, so the built line differs from
// the source line.
const SERVER_TS = `declare function setTimeout(callback: () => void, ms: number): unknown;

interface Card {
  number: string;
  amount: number;
}

type Charge = { card: Card; retries: number };

export function chargeCard(charge: Charge): never {
  throw new TypeError('declined ' + String(charge.retries));
}

setTimeout(() => chargeCard({ card: { number: 'x', amount: 1 }, retries: 0 }), 10);
`;

function lineOf(text: string, needle: string): number {
  const index = text.split('\n').findIndex((line) => line.includes(needle));
  expect(index, `"${needle}" not found`).toBeGreaterThanOrEqual(0);
  return index + 1;
}

/** A temp repository holding src/server.ts built by tsc into dist/, with or without source maps. */
function buildApp(prefix: string, sourceMap: boolean): string {
  const root = realpathSync(tempDir(prefix));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'server.ts'), SERVER_TS);
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'es2022',
        lib: ['es2022'],
        types: [],
        strict: true,
        rootDir: 'src',
        outDir: 'dist',
        sourceMap,
      },
      include: ['src'],
    }),
  );
  const built = spawnSync(process.execPath, [TSC, '-p', join(root, 'tsconfig.json')], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(built.status, `tsc failed:\n${built.stdout}\n${built.stderr}`).toBe(0);
  return root;
}

/** Runs dist/server.js under the agent and returns the error line it wrote. */
function runApp(root: string): ErrorRecord {
  const result = spawnSync(process.execPath, ['--require', CJS_AGENT, join('dist', 'server.js')], {
    cwd: root,
    env: cliEnv({ PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50' }),
    encoding: 'utf8',
    timeout: 30_000,
  });
  const errors = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as { type?: unknown })
    .filter((line): line is ErrorRecord => line.type === 'error');
  expect(errors, `no error line:\n${result.stdout}\n${result.stderr}`).toHaveLength(1);
  return errors[0] as ErrorRecord;
}

/** The error the collector keeps for `record`, symbolized relative to `root`. */
async function collectError(
  record: unknown,
  root: string,
  options: { maxFileBytes?: number } = {},
): Promise<{ frames: ErrorFrame[]; count: number; failed: number }> {
  const symbolizer = createErrorFrameSymbolizer({ repoRoot: root, ...options });
  try {
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      symbolizeErrorFrames: symbolizer.symbolize,
    });
    await collector.consume(Readable.from([record]));
    const errors = collector.windows.snapshot()[0]?.errors;
    expect(errors, 'the window lists no error').toBeDefined();
    return {
      frames: errors?.items[0]?.frames ?? [],
      count: errors?.count ?? 0,
      failed: collector.symbolization?.failed ?? -1,
    };
  } finally {
    await symbolizer.close();
  }
}

// One source-map segment: [generatedColumn, sourceIndex, originalLine, originalColumn], 0-based.
type Segment = [number, number, number, number];
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function vlq(value: number): string {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = rest & 31;
    rest >>>= 5;
    if (rest > 0) digit |= 32;
    out += BASE64.charAt(digit);
  } while (rest > 0);
  return out;
}

/** A v3 map with one segment per generated line, all in source 0. */
function mapJson(source: string, lines: Segment[]): string {
  let previous: Segment = [0, 0, 0, 0];
  const mappings = lines
    .map((segment) => {
      const encoded =
        vlq(segment[0]) +
        vlq(segment[1] - previous[1]) +
        vlq(segment[2] - previous[2]) +
        vlq(segment[3] - previous[3]);
      previous = segment;
      return encoded;
    })
    .join(';');
  return JSON.stringify({ version: 3, sources: [source], names: [], mappings });
}

/** A two-line built file whose sourceMappingURL names `mapUrl`. */
function writeBuilt(file: string, mapUrl: string): void {
  writeFileSync(file, `exports.a = 1;\nthrow new Error('x');\n//# sourceMappingURL=${mapUrl}\n`);
}

function frame(file: string, line = 2, column = 1, fn = 'run'): ErrorFrame {
  return { file, line, column, function: fn };
}

describe('error frame symbolization (CORE-523)', () => {
  it(
    'AC-1: a TypeScript app built with source maps reports the .ts file and its line, repo-relative and in-app',
    async () => {
      const root = buildApp('pharn-node-diagnostics-symbolize-ts-maps-', true);
      const record = runApp(root);
      const builtTop = record.frames[0];
      expect(builtTop?.file).toBe(join(root, 'dist', 'server.js'));

      const { frames, count, failed } = await collectError(record, root);
      expect(count).toBe(1);
      expect(failed).toBe(0);
      const top = frames[0];
      expect(top).toMatchObject({
        file: join(root, 'src', 'server.ts'),
        path: 'src/server.ts',
        line: lineOf(SERVER_TS, "throw new TypeError('declined '"),
        function: 'chargeCard',
        inApp: true,
      });
      expect(top).not.toHaveProperty('unmapped');
      // A frame in Node's own code is not the app's and carries no repository path.
      const internal = frames.find((entry) => entry.file.startsWith('node:'));
      expect(internal).toMatchObject({ inApp: false, unmapped: true });
      expect(internal).not.toHaveProperty('path');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'AC-2: the same app built without source maps reports unmapped frames at the built position, never a source line',
    async () => {
      const root = buildApp('pharn-node-diagnostics-symbolize-ts-nomaps-', false);
      const builtText = readFileSync(join(root, 'dist', 'server.js'), 'utf8');
      const record = runApp(root);

      const { frames } = await collectError(record, root);
      const top = frames[0];
      const builtLine = lineOf(builtText, "throw new TypeError('declined '");
      expect(builtLine).not.toBe(lineOf(SERVER_TS, "throw new TypeError('declined '"));
      expect(top).toMatchObject({
        file: join(root, 'dist', 'server.js'),
        path: 'dist/server.js',
        line: builtLine,
        column: record.frames[0]?.column,
        inApp: true,
        unmapped: true,
      });
      for (const entry of frames) expect(entry.unmapped).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'AC-3: a map naming a source outside the root is refused, a malformed map costs that frame only, and outside, node_modules and internal frames are not in-app',
    async () => {
      const root = realpathSync(tempDir('pharn-node-diagnostics-symbolize-roots-'));
      const outside = realpathSync(tempDir('pharn-node-diagnostics-symbolize-outside-'));
      const dist = join(root, 'dist');
      mkdirSync(dist);
      mkdirSync(join(root, 'node_modules', 'lib'), { recursive: true });

      // escape.js: its map's source resolves above the root.
      writeBuilt(join(dist, 'escape.js'), 'escape.js.map');
      writeFileSync(
        join(dist, 'escape.js.map'),
        mapJson('../../../etc/secret.ts', [
          [0, 0, 0, 0],
          [0, 0, 6, 0],
        ]),
      );
      // farmap.js: its map file itself lies outside the root.
      writeBuilt(join(dist, 'farmap.js'), `${join(outside, 'far.js.map')}`);
      writeFileSync(
        join(outside, 'far.js.map'),
        mapJson('../src/far.ts', [
          [0, 0, 0, 0],
          [0, 0, 4, 0],
        ]),
      );
      // broken.js: a map that is not JSON.
      writeBuilt(join(dist, 'broken.js'), 'broken.js.map');
      writeFileSync(join(dist, 'broken.js.map'), '{ not json');
      // good.js: a valid map into src/good.ts.
      writeBuilt(join(dist, 'good.js'), 'good.js.map');
      writeFileSync(
        join(dist, 'good.js.map'),
        mapJson('../src/good.ts', [
          [0, 0, 0, 0],
          [0, 0, 9, 4],
        ]),
      );
      // A dependency without a map.
      writeFileSync(join(root, 'node_modules', 'lib', 'index.js'), 'exports.a = 1;\nthrow 1;\n');

      const input = [
        frame(join(dist, 'escape.js')),
        frame(join(dist, 'farmap.js')),
        frame(join(dist, 'broken.js')),
        frame(join(dist, 'good.js')),
        frame(join(root, 'node_modules', 'lib', 'index.js')),
        frame(join(outside, 'elsewhere.js')),
        frame('node:internal/timers', 594, 17, 'listOnTimeout'),
      ];
      const symbolizer = createErrorFrameSymbolizer({ repoRoot: root });
      let frames: ErrorFrame[];
      try {
        frames = await symbolizer.symbolize(input);
      } finally {
        await symbolizer.close();
      }

      expect(frames).toHaveLength(input.length);
      const [escape, farmap, broken, good, dependency, elsewhere, internal] = frames;
      // Refused: the built position is kept and flagged.
      expect(escape).toEqual({ ...input[0], inApp: true, path: 'dist/escape.js', unmapped: true });
      expect(farmap).toEqual({ ...input[1], inApp: true, path: 'dist/farmap.js', unmapped: true });
      // The malformed map costs its own frame only: the next frame still maps.
      expect(broken).toEqual({ ...input[2], inApp: true, path: 'dist/broken.js', unmapped: true });
      expect(good).toEqual({
        file: join(root, 'src', 'good.ts'),
        line: 10,
        column: 5,
        function: 'run',
        inApp: true,
        path: 'src/good.ts',
      });
      // Not the app's: never a repository path.
      expect(dependency).toEqual({ ...input[4], inApp: false, unmapped: true });
      expect(elsewhere).toEqual({ ...input[5], inApp: false, unmapped: true });
      expect(internal).toEqual({ ...input[6], inApp: false, unmapped: true });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'AC-4: a 50 MiB source map is refused by the default cap and the error is still reported',
    async () => {
      const root = realpathSync(tempDir('pharn-node-diagnostics-symbolize-big-'));
      const dist = join(root, 'dist');
      mkdirSync(dist);
      writeBuilt(join(dist, 'big.js'), 'big.js.map');
      const mapFile = join(dist, 'big.js.map');
      const head = mapJson('../src/big.ts', [
        [0, 0, 0, 0],
        [0, 0, 7, 0],
      ]).slice(0, -1);
      const padding = Buffer.alloc(50 * MIB, 'a');
      writeFileSync(
        mapFile,
        Buffer.concat([Buffer.from(`${head},"x_pad":"`), padding, Buffer.from('"}')]),
      );
      try {
        const record = {
          type: 'error',
          pid: 7,
          timestamp: Date.now(),
          origin: 'uncaught',
          class: 'Error',
          frames: [frame(join(dist, 'big.js'))],
        };
        const { frames, count, failed } = await collectError(record, root);
        expect(count).toBe(1);
        expect(failed).toBe(0);
        expect(frames).toEqual([
          { ...frame(join(dist, 'big.js')), inApp: true, path: 'dist/big.js', unmapped: true },
        ]);
      } finally {
        rmSync(mapFile, { force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
