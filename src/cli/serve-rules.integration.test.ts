import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BIN,
  cleanup,
  cliEnv,
  makeSample,
  openEvents,
  parseSse,
  repoRoot,
  startNode,
  STARTUP_TIMEOUT_MS,
  STOP_TIMEOUT_MS,
  tempDir,
  track,
  URL_LINE,
  waitFor,
  waitForExit,
  waitForPort,
  waitForStderr,
  windowsOf,
  type SseConnection,
} from '../../test/support.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import { main, type MainIo } from './main.js';
import { openRules } from './rules.js';

// CORE-1324: `pharn-node-diagnostics serve --rules <file>` runs user rules on the closed windows, in the sandbox.

const BASE_MS = 1_700_000_000_000;
const MS = 1_000_000;
const WAIT_MS = 20_000;
const INPUT_ENDED = 'input ended; still serving the collected data (Ctrl-C to stop)';
const LAG_RULE = '{"pharn-node-diagnostics/event-loop-lag":{"thresholdNs":50000000,"windows":3}}';
const HEALTHY_RULE = `
const last = windows[windows.length - 1];
return [{ windowStart: last.start, message: 'saw ' + last.count + ' samples' }];
`;

afterAll(cleanup, 60_000);

/** Writes one rule (or capture) file in a fresh directory. */
function file(name: string, text: string): string {
  const path = join(tempDir('pharn-node-diagnostics-serve-rules-'), name);
  writeFileSync(path, text);
  return path;
}

/** The built CLI in a directory with no node_modules above it. */
function isolatedBin(): string {
  const dir = tempDir('pharn-node-diagnostics-no-ivm-');
  cpSync(join(repoRoot, 'dist', 'esm'), join(dir, 'esm'), { recursive: true });
  return join(dir, 'esm', 'cli', 'bin.js');
}

/** One sample in the window `index` seconds after the base time. */
const line = (index: number, maxNs = MS): string =>
  encodeNdjsonLine(makeSample(BASE_MS + index * 1000 + 100, maxNs));

type Served = {
  lines: string[];
  stdin: PassThrough;
  exited: Promise<number>;
  /** The dashboard port, once the URL line is written. */
  port: () => Promise<number>;
  stop: () => Promise<number>;
};

/** Runs `main` in this process with its own signals and stdin. */
function serve(argv: readonly string[]): Served {
  const signals = new EventEmitter();
  const lines: string[] = [];
  const stdin = new PassThrough();
  const io: MainIo = {
    env: {},
    stdin: () => stdin,
    output: () => new PassThrough().resume(),
    signals,
    write: (text) => lines.push(text),
    forceExit: (code) => {
      throw new Error(`forced exit ${String(code)}: ${lines.join('\n')}`);
    },
    stdout: () => undefined,
  };
  const exited = main(['serve', '--port', '0', ...argv], io);
  const url = (): RegExpExecArray | null => URL_LINE.exec(lines.join('\n'));
  return {
    lines,
    stdin,
    exited,
    port: async () => {
      await waitFor(
        () => url() !== null,
        STARTUP_TIMEOUT_MS,
        () => `the dashboard:\n${lines.join('\n')}`,
      );
      return Number(url()?.[1]);
    },
    stop: () => {
      signals.emit('SIGTERM');
      return exited;
    },
  };
}

function alertsOf(connection: SseConnection): unknown[] {
  return parseSse(connection.body())
    .filter((event) => event.event === 'alert')
    .map((event) => JSON.parse(event.data.join('\n')) as unknown);
}

describe('pharn-node-diagnostics serve --rules', () => {
  it('AC1: the bundled event-loop-lag rule fires on 3 windows over 50 ms, on stderr and /events', async () => {
    // The lag comes last: whether a later calm window is a run of its own depends on timing.
    const capture = [5, 120, 120, 120].map((ms, i) => line(i, ms * MS)).join('');
    const run = serve(['--rules', file('lag.json', LAG_RULE), file('capture.ndjson', capture)]);
    try {
      const port = await run.port();
      await waitFor(
        () => run.lines.includes(INPUT_ENDED),
        WAIT_MS,
        () => run.lines.join('\n'),
      );
      expect(run.lines.filter((text) => text.startsWith('alert '))).toEqual([
        'alert firing rule "pharn-node-diagnostics/event-loop-lag": event-loop max 120000000 ns above 50000000 ns' +
          ' for 3 consecutive windows in the window starting 1700000003000 (+2 more findings)',
      ]);
      const events = await openEvents(port);
      await waitFor(() => alertsOf(events).length > 0, WAIT_MS, 'the alert event');
      expect(alertsOf(events)).toEqual([
        expect.objectContaining({
          kind: 'rule',
          state: 'firing',
          ruleId: 'pharn-node-diagnostics/event-loop-lag',
          count: 3,
          windowStart: BASE_MS + 3000,
          windowEnd: BASE_MS + 4000,
        }),
      ]);
    } finally {
      expect(await run.stop()).toBe(0);
    }
    expect(run.lines.at(-1)).toContain(' collector.ruleFailed=0 collector.ruleSkippedWindows=0');
  }, 60_000);

  it('AC2: an endless rule is stopped and reported once, while windows and other rules go on', async () => {
    const run = serve([
      '--rules',
      file('loop.js', 'while (true) {}'),
      '--rules',
      file('healthy.js', HEALTHY_RULE),
    ]);
    let next = 0;
    const closeWindows = (count: number): void => {
      for (let i = 0; i < count; i += 1) run.stdin.write(line(next++));
    };
    try {
      const events = await openEvents(await run.port());
      closeWindows(3);
      const failed =
        'rule "loop" failed: PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT: the rule exceeded the 1000 ms timeout';
      await waitFor(
        () => run.lines.includes(failed),
        WAIT_MS,
        () => `the timeout:\n${run.lines.join('\n')}`,
      );
      const before = windowsOf(events).length;
      closeWindows(3);
      await waitFor(() => windowsOf(events).length >= before + 3, WAIT_MS, 'windows after it');
      const healthy = 'alert firing rule "healthy": saw 1 samples';
      await waitFor(
        () => run.lines.some((text) => text.startsWith(healthy)),
        WAIT_MS,
        () => `the healthy rule's alert:\n${run.lines.join('\n')}`,
      );
      expect(run.lines.filter((text) => text === failed)).toHaveLength(1);
    } finally {
      expect(await run.stop()).toBe(0);
    }
    expect(run.lines.at(-1)).toMatch(/ collector\.ruleFailed=[1-9]\d* /);
  }, 60_000);

  describe('AC3: without isolated-vm', () => {
    it('--rules exits with 2 and one line that says what to install', async () => {
      const run = startNode([isolatedBin(), 'serve', '--port', '0', '--rules', file('r.js', '')]);
      run.child.stdin.end();
      expect((await waitForExit(run, STARTUP_TIMEOUT_MS)).code).toBe(2);
      expect(run.stdout()).toBe('');
      expect(run.stderr()).toMatch(
        /^pharn-node-diagnostics: cannot use --rules: [^\n]*`npm install isolated-vm`[^\n]*\n$/,
      );
    }, 60_000);

    it('serve without --rules still starts and stops cleanly', async () => {
      const run = startNode([isolatedBin(), 'serve', '--port', '0']);
      await waitForPort(run);
      run.child.stdin.end(line(0));
      await waitFor(() => run.stderr().includes(INPUT_ENDED), WAIT_MS, 'the input end');
      expect(run.stderr()).not.toContain('collector.rule');
      // Windows has no graceful signal for a child; cleanup() stops it there.
      if (process.platform === 'win32') return;
      run.child.kill('SIGTERM');
      expect((await waitForExit(run, STOP_TIMEOUT_MS)).code).toBe(0);
    }, 60_000);
  });

  const lag = (params: string): string => `{"pharn-node-diagnostics/event-loop-lag":${params}}`;
  it.each<[string, Array<[string, string]>, RegExp]>([
    [
      'a syntax error',
      [['bad.js', 'return [;']],
      /bad\.js: rule "bad" cannot run: Unexpected token .*:1:9\]/,
    ],
    [
      'an unknown bundled rule',
      [['x.json', '{"pharn-node-diagnostics/nope":{}}']],
      /unknown bundled rule/,
    ],
    ['a prototype key', [['x.json', '{"toString":{}}']], /unknown bundled rule "toString"/],
    ['a bad parameter', [['x.json', lag('{"windows":0}')]], /"windows" must be at least 1/],
    ['no bundled rule', [['x.json', '{}']], /x\.json: names no rule/],
    ['a JSON array', [['x.json', '[]']], /must hold an object from bundled rule id/],
    ['broken JSON', [['x.json', '{\n"a"\n']], /x\.json: .*JSON/],
    ['another extension', [['x.txt', '']], /x\.txt: expected a \.js or \.json file/],
    ['a file over 1 MiB', [['x.js', ' '.repeat(1024 * 1024 + 1)]], /over the limit of 1 MiB/],
    [
      'the same id twice',
      [
        ['same.js', 'return []'],
        ['same.js', 'return []'],
      ],
      /rule "same" is given more than once/,
    ],
  ])('refuses %s at start: exit 2 and one line', async (_what, files, message) => {
    const run = serve(files.flatMap(([name, text]) => ['--rules', file(name, text)]));
    expect(await run.exited).toBe(2);
    expect(run.lines).toHaveLength(1);
    expect(run.lines[0]).toMatch(/^cannot use --rules: [^\n]+$/);
    expect(run.lines[0]).toMatch(message);
  });

  it('refuses a missing file and a directory at start: exit 2 and one line', async () => {
    const directory = join(tempDir('pharn-node-diagnostics-serve-rules-'), 'dir.js');
    mkdirSync(directory);
    for (const [path, reason] of [
      [join(tempDir('pharn-node-diagnostics-serve-rules-'), 'missing.js'), 'ENOENT'],
      [tempDir('pharn-node-diagnostics-serve-rules-'), 'expected a .js or .json file'],
      [directory, 'not a regular file'],
    ] as const) {
      const run = serve(['--rules', path]);
      expect(await run.exited).toBe(2);
      expect(run.lines).toEqual([expect.stringContaining(`cannot use --rules: ${path}: `)]);
      expect(run.lines[0]).toContain(reason);
    }
  });

  it('takes every rule of one .json file, saved with a byte order mark', async () => {
    const text =
      '\uFEFF{"pharn-node-diagnostics/heap-growth":{},"pharn-node-diagnostics/gc-pause-share":{}}';
    const opened = await openRules([file('two.json', text)]);
    try {
      expect(opened.rules.map(({ id }) => id)).toEqual([
        'pharn-node-diagnostics/heap-growth',
        'pharn-node-diagnostics/gc-pause-share',
      ]);
    } finally {
      await opened.close();
    }
  });

  it('takes a rule whose first line is an HTML-like comment', async () => {
    const opened = await openRules([file('html.js', `--> a comment${HEALTHY_RULE}`)]);
    try {
      expect(opened.rules.map(({ id }) => id)).toEqual(['html']);
    } finally {
      await opened.close();
    }
  });

  // Windows has no graceful signal for a child.
  it.skipIf(process.platform === 'win32')(
    'stops within its limit while a sandbox is still starting',
    async () => {
      const bin = isolatedBin();
      const addon = join(bin, '..', '..', '..', 'node_modules', 'isolated-vm');
      mkdirSync(addon, { recursive: true });
      writeFileSync(join(addon, 'package.json'), '{"type":"module","main":"index.js"}');
      const real = pathToFileURL(join(repoRoot, 'node_modules', 'isolated-vm', 'isolated-vm.js'));
      // The real addon for the first sandbox; the second one never gets ready.
      writeFileSync(
        join(addon, 'index.js'),
        `import { existsSync, writeFileSync } from 'node:fs';
export { default } from ${JSON.stringify(real.href)};
const first = new URL('first', import.meta.url);
if (existsSync(first)) {
  writeFileSync(new URL('second', import.meta.url), '');
  await new Promise((resolve) => setTimeout(resolve, 60_000));
}
writeFileSync(first, '');
`,
      );
      // One built-in call the timeout cannot interrupt, so the first sandbox is killed.
      const stuck = 'return Array.prototype.indexOf.call({ length: 2 ** 53 - 1 }, 1);';
      const run = startNode([bin, 'serve', '--port', '0', '--rules', file('stuck.js', stuck)]);
      await waitForPort(run);
      run.child.stdin.write(line(0) + line(1));
      await waitForStderr(run, /rule "stuck" failed: PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT/, WAIT_MS);
      run.child.stdin.write(line(2) + line(3));
      await waitFor(() => existsSync(join(addon, 'second')), WAIT_MS, 'the second sandbox');
      run.child.kill('SIGTERM');
      expect((await waitForExit(run, STOP_TIMEOUT_MS)).code).toBe(0);
      expect(run.stderr()).toContain(' collector.ruleFailed=2 collector.ruleSkippedWindows=1');
    },
    60_000,
  );

  it.skipIf(process.platform === 'win32')(
    'Ctrl-C (SIGINT to the whole process group) stops it cleanly, with no sandbox crash reported',
    async () => {
      const args = [BIN, 'serve', '--port', '0', '--rules', file('loop.js', 'while (true) {}')];
      const run = track(
        // Detached: its own process group, as a shell gives a foreground job.
        spawn(process.execPath, args, {
          cwd: repoRoot,
          env: cliEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        }),
      );
      const events = await openEvents(await waitForPort(run));
      run.child.stdin.write(line(0) + line(1));
      await waitFor(() => windowsOf(events).length > 0, WAIT_MS, 'a window');
      process.kill(-(run.child.pid as number), 'SIGINT');
      expect((await waitForExit(run, STOP_TIMEOUT_MS)).code).toBe(0);
      expect(run.stderr()).toContain('received SIGINT, shutting down');
      // The rule in flight ends by its own timeout, not as a crash.
      expect(run.stderr()).toContain('rule "loop" failed: PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT');
      expect(run.stderr()).not.toMatch(/sandbox child|PHARN_NODE_DIAGNOSTICS_SANDBOX_CRASHED/);
    },
    60_000,
  );
});
