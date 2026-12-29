import { EventEmitter } from 'node:events';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { request, type ClientRequest } from 'node:http';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { makeMonorepo, type Monorepo } from '../../test/monorepo.js';
import { cleanup, tempDir } from '../../test/support.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import { errorSignature } from '../collector/index.js';
import { main, type MainIo } from './main.js';

// CORE-523: `pharn-node-diagnostics serve --repo-root <dir>` maps every error frame through the source maps
// under <dir> and names the source file relative to it. CORE-1148: `--repo-subdir` puts the app's
// folder in the repository before that path.

const URL_LINE = /^dashboard at http:\/\/127\.0\.0\.1:(\d+)$/;
const INPUT_ENDED = 'input ended; still serving the collected data (Ctrl-C to stop)';
const TIMEOUT_MS = 20_000;

afterAll(cleanup, 60_000);

/** A repository holding dist/app.js with a map into src/app.ts (line 2 maps to line 8). */
function writeRepo(): string {
  const root = realpathSync(tempDir('pharn-node-diagnostics-serve-repo-root-'));
  mkdirSync(join(root, 'dist'));
  writeFileSync(
    join(root, 'dist', 'app.js'),
    "exports.a = 1;\nthrow new Error('x');\n//# sourceMappingURL=app.js.map\n",
  );
  // Line 1 -> source line 1, line 2 -> source line 8 (AAAA;AAOA).
  writeFileSync(
    join(root, 'dist', 'app.js.map'),
    JSON.stringify({ version: 3, sources: ['../src/app.ts'], names: [], mappings: 'AAAA;AAOA' }),
  );
  return root;
}

function writeCapture(root: string): string {
  const path = join(root, 'capture.ndjson');
  writeFileSync(
    path,
    encodeNdjsonLine({
      type: 'error',
      pid: 7,
      timestamp: Date.now(),
      origin: 'uncaught',
      class: 'Error',
      frames: [{ file: join(root, 'dist', 'app.js'), line: 2, column: 1, function: 'boot' }],
    }),
  );
  return path;
}

type Served = {
  port: number;
  lines: string[];
  exited: Promise<number>;
  stop: () => Promise<number>;
};

async function serve(argv: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<Served> {
  const signals = new EventEmitter();
  const lines: string[] = [];
  let onUrl: (port: number) => void = () => undefined;
  const started = new Promise<number>((resolve) => {
    onUrl = resolve;
  });
  const io: MainIo = {
    env,
    stdin: () => new PassThrough(),
    output: () => new PassThrough(),
    signals,
    write: (text) => {
      lines.push(text);
      const match = URL_LINE.exec(text);
      if (match?.[1] !== undefined) onUrl(Number(match[1]));
    },
    forceExit: (code) => {
      throw new Error(`forced exit ${String(code)}: ${lines.join('\n')}`);
    },
    stdout: () => undefined,
  };
  const exited = main(argv, io);
  const port = await Promise.race([started, exited.then(() => -1)]);
  return {
    port,
    lines,
    exited,
    stop: () => {
      signals.emit('SIGTERM');
      return exited;
    },
  };
}

async function waitForLine(lines: string[], line: string): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!lines.includes(line)) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for "${line}":\n${lines.join('\n')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The first `window` event GET /events replays that lists errors. */
function errorWindow(port: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = '';
    const req: ClientRequest = request(
      { host: '127.0.0.1', port, path: '/events', method: 'GET' },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          const window = body
            .split('\n\n')
            .filter((block) => block.startsWith('event: window\n'))
            .map(
              (block) =>
                JSON.parse(block.slice(block.indexOf('data: ') + 6)) as Record<string, unknown>,
            )
            .find((entry) => entry['errors'] !== undefined);
          if (window !== undefined) {
            clearTimeout(timer);
            req.destroy();
            resolve(window);
          }
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy(new Error(`no window with errors in time:\n${body}`));
    }, TIMEOUT_MS);
    req.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.end();
  });
}

describe('pharn-node-diagnostics serve --repo-root', () => {
  it('reports the source file, repo-relative, and the source line of an error frame', async () => {
    const root = writeRepo();
    const served = await serve(['serve', '--port', '0', writeCapture(root)], {
      PHARN_NODE_DIAGNOSTICS_REPO_ROOT: root,
    });
    try {
      await waitForLine(served.lines, INPUT_ENDED);
      const window = await errorWindow(served.port);
      const errors = window['errors'] as { items: { frames: unknown[] }[] };
      expect(errors.items[0]?.frames).toEqual([
        {
          file: join(root, 'src', 'app.ts'),
          line: 8,
          column: 1,
          function: 'boot',
          inApp: true,
          path: 'src/app.ts',
        },
      ]);
    } finally {
      expect(await served.stop()).toBe(0);
    }
  }, 30_000);

  it('exits 1 before reading input when --repo-root is not a directory', async () => {
    const root = writeRepo();
    const served = await serve([
      'serve',
      '--port',
      '0',
      '--repo-root',
      join(root, 'missing'),
      writeCapture(root),
    ]);
    expect(await served.exited).toBe(1);
    expect(served.lines.join('\n')).toMatch(/--repo-root/);
  }, 30_000);
});

describe('pharn-node-diagnostics serve --repo-subdir', () => {
  let repo: Monorepo;

  beforeEach(() => {
    repo = makeMonorepo(tempDir('pharn-node-diagnostics-serve-repo-subdir-'));
  });

  /** Serves one error of the app in `apps/web`: the exit code, stderr and the error as listed. */
  async function run(argv: readonly string[], env: NodeJS.ProcessEnv = {}) {
    const capture = join(repo.root, 'capture.ndjson');
    writeFileSync(
      capture,
      encodeNdjsonLine({
        type: 'error',
        pid: 7,
        timestamp: Date.now(),
        origin: 'uncaught',
        class: 'Error',
        frames: [
          { file: repo.mappedChunk, line: 1, column: 52, function: 'd' },
          { file: repo.unmappedChunk, line: 1, column: 52, function: 'd' },
          { file: repo.dependency, line: 1, column: 1, function: 'dep' },
          { file: 'node:internal/timers', line: 1, column: 1, function: 'tick' },
        ],
      }),
    );
    const served = await serve(
      ['serve', '--port', '0', '--repo-root', repo.app, ...argv, capture],
      env,
    );
    let exitCode: number;
    let listed: { signature: string; frames: { file: string; path?: string }[] } | undefined;
    try {
      await waitForLine(served.lines, INPUT_ENDED);
      const errors = (await errorWindow(served.port))['errors'] as {
        items: { signature: string; frames: { file: string; path?: string }[] }[];
      };
      listed = errors.items[0];
    } finally {
      exitCode = await served.stop();
    }
    return { lines: served.lines, exitCode, listed };
  }

  const UNMAPPED = '.next/server/chunks/ssr/[root-of-the-server]__nomap._.js';

  it('puts the folder before every in-app path, and the signature is that of those paths', async () => {
    const { lines, exitCode, listed } = await run([], {
      PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR: 'apps/web',
    });
    expect(exitCode).toBe(0);
    expect(listed?.frames).toEqual([
      {
        file: join(repo.app, 'lib', 'thrower.ts'),
        line: 10,
        column: 21,
        function: 'd',
        inApp: true,
        path: 'apps/web/lib/thrower.ts',
      },
      {
        file: repo.unmappedChunk,
        line: 1,
        column: 52,
        function: 'd',
        inApp: true,
        path: `apps/web/${UNMAPPED}`,
        unmapped: true,
      },
      expect.objectContaining({ file: repo.dependency, inApp: false }),
      expect.objectContaining({ file: 'node:internal/timers', inApp: false }),
    ]);
    expect(listed?.signature).toBe(
      errorSignature({ class: 'Error', frames: listed?.frames as never }).signature,
    );
    expect(lines.join('\n')).not.toMatch(/warning:/);
  }, 30_000);

  it('leaves the paths as they are without the setting', async () => {
    const { lines, exitCode, listed } = await run([]);
    expect(exitCode).toBe(0);
    expect(listed?.frames.map((frame) => frame.path)).toEqual([
      'lib/thrower.ts',
      UNMAPPED,
      undefined,
      undefined,
    ]);
    expect(lines.join('\n')).not.toMatch(/warning:/);
  }, 30_000);

  it.each(['../x', '/abs'])(
    'warns once about %s at start, keeps the paths and exits 0',
    async (value) => {
      const { lines, exitCode, listed } = await run(['--repo-subdir', value]);
      expect(exitCode).toBe(0);
      const warnings = lines.filter((line) =>
        /^warning: PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR/.test(line),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(JSON.stringify(value));
      expect(lines.indexOf(warnings[0] ?? '')).toBeLessThan(lines.indexOf(INPUT_ENDED));
      expect(listed?.frames[0]).toMatchObject({ path: 'lib/thrower.ts' });
      expect(listed?.frames[1]).toMatchObject({ path: UNMAPPED });
    },
    30_000,
  );

  it('warns about a bad value without --repo-root too', async () => {
    const served = await serve(['serve', '--port', '0', writeCapture(writeRepo())], {
      PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR: '../x',
    });
    await waitForLine(served.lines, INPUT_ENDED);
    expect(await served.stop()).toBe(0);
    expect(served.lines.filter((line) => line.startsWith('warning: '))).toHaveLength(1);
  }, 30_000);
});
