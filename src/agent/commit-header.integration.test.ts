import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, repoRoot, tempDir } from '../../test/support.js';
import { createCollector, createNdjsonDecoder } from '../collector/index.js';
import { COMMIT_VARIABLES } from './commit.js';

// The built agent in a real process: its header line names its Node.js version. The commit
// it reads at start reaches the collector's windows and spans through that line, and a value that is
// not a commit is ignored without stopping anything.

const AGENT_ENTRY = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
const INTERVAL_MS = 25;
const SHA = 'fa1eade47b73733d6312d5abfad33ce9e4068081';

/** Serves two requests, stays alive for about ten sampling intervals, then exits on its own. */
const APP = `
import { createServer, get } from 'node:http';
const server = createServer((req, res) => res.end('ok'));
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  for (let i = 0; i < 2; i += 1) {
    await new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/r' + i, agent: false }, (res) => {
        res.on('end', resolve);
        res.resume();
      }).on('error', reject);
    });
  }
  server.close();
  setTimeout(() => {}, ${String(INTERVAL_MS * 10)});
});
`;

/** Ends at once; with `NO_SAMPLE`, also on a slow machine before the agent's first sample. */
const SHORT_APP = 'process.exitCode = 0;\n';
const NO_SAMPLE = { PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '60000' };

/** The test's environment without any PHARN_NODE_DIAGNOSTICS_* or commit variable, plus `extra`. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !name.startsWith('PHARN_NODE_DIAGNOSTICS_') &&
      name !== 'NODE_OPTIONS' &&
      !COMMIT_VARIABLES.includes(name)
    ) {
      env[name] = value;
    }
  }
  return { ...env, PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: String(INTERVAL_MS), ...extra };
}

/** What every header line of a child says: the child runs this process's Node.js. */
const WRITER = {
  type: 'header',
  pid: expect.any(Number) as number,
  nodeVersion: process.versions.node,
};

type Run = { stdout: string; stderr: string; lines: Array<Record<string, unknown>> };

/** Runs the app under the built agent; it must exit 0 on its own. */
function runApp(extra: Record<string, string>, source: string = APP): Run {
  const dir = tempDir('pharn-node-diagnostics-commit-');
  const app = join(dir, 'app.mjs');
  writeFileSync(app, source);
  const child = spawnSync(process.execPath, ['--import', AGENT_ENTRY, app], {
    cwd: dir,
    env: childEnv(extra),
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(child.error, String(child.error)).toBeUndefined();
  expect(child.status, `child exited ${String(child.status)}:\n${child.stderr}`).toBe(0);
  const lines = child.stdout
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { stdout: child.stdout, stderr: child.stderr, lines };
}

async function collect(stdout: string) {
  const collector = createCollector({ windowMs: INTERVAL_MS * 2, capacity: 1024 });
  await pipeline(Readable.from([stdout]), createNdjsonDecoder(), (records) =>
    collector.consume(records),
  );
  return collector;
}

afterAll(cleanup);

describe('the commit the process runs', () => {
  it('with PHARN_NODE_DIAGNOSTICS_COMMIT set to a valid sha, the header line names it and every window and span in the collector carries it', async () => {
    const run = runApp({ PHARN_NODE_DIAGNOSTICS_COMMIT: SHA });
    expect(run.stderr).toBe('');
    expect(run.lines[0]).toEqual({ ...WRITER, commit: SHA });
    expect(run.lines.filter((line) => line['type'] === 'header')).toHaveLength(1);

    const collector = await collect(run.stdout);
    const windows = collector.windows.snapshot();
    const spans = collector.spans.snapshot();
    expect(windows.length).toBeGreaterThan(0);
    expect(spans).toHaveLength(2);
    for (const record of [...windows, ...spans]) {
      expect(record.commit).toBe(SHA);
    }
    expect(collector.ignored).toBe(0);
  }, 120_000);

  it.each([
    ['not-a-sha', 'not-a-sha'],
    ['a value 10,000 characters long', 'f'.repeat(10_000)],
  ])(
    'with PHARN_NODE_DIAGNOSTICS_COMMIT set to %s, no commit is recorded, the value is counted, and the process runs normally',
    async (_label, value) => {
      const run = runApp({ PHARN_NODE_DIAGNOSTICS_COMMIT: value, VERCEL_GIT_COMMIT_SHA: SHA });
      expect(run.lines[0]).toEqual({ ...WRITER, commitIgnored: 1 });
      expect(run.stderr).toContain(
        '[pharn-node-diagnostics] warning: ignoring PHARN_NODE_DIAGNOSTICS_COMMIT',
      );
      expect(run.stderr).not.toContain(value);
      expect(run.stdout).not.toContain(SHA);

      const collector = await collect(run.stdout);
      expect(collector.windows.snapshot().length).toBeGreaterThan(0);
      expect(collector.spans.snapshot()).toHaveLength(2);
      for (const record of [...collector.windows.snapshot(), ...collector.spans.snapshot()]) {
        expect(record).not.toHaveProperty('commit');
      }
    },
    120_000,
  );

  it('with no variable set, the header line names the Node.js version alone, and every other line is a sample or a span', () => {
    const run = runApp({});
    expect(run.stderr).toBe('');
    const [header, ...records] = run.lines;
    expect(header).toEqual(WRITER);
    expect(records.length).toBeGreaterThan(0);
    for (const line of records) {
      expect([undefined, 'span']).toContain(line['type']);
      expect(line).not.toHaveProperty('commit');
    }
  }, 120_000);

  it('a process that ends before its first sample writes nothing with no variable set, and its header line with a commit', () => {
    const { stdout, stderr } = runApp(NO_SAMPLE, SHORT_APP);
    expect({ stdout, stderr }).toEqual({ stdout: '', stderr: '' });
    const named = runApp({ ...NO_SAMPLE, PHARN_NODE_DIAGNOSTICS_COMMIT: SHA }, SHORT_APP);
    expect(named.lines).toEqual([{ ...WRITER, commit: SHA }]);
  }, 120_000);

  it('a process that ends before its first sample with spans to write puts the header line before them', () => {
    const run = runApp(NO_SAMPLE);
    expect(run.lines[0]).toEqual(WRITER);
    expect(run.lines.map((line) => line['type'])).toEqual(['header', 'span', 'span']);
  }, 120_000);

  it('a short process before the app on one stream takes none of the windows and spans of the app', async () => {
    // What `(node short.mjs; node app.mjs) | pharn-node-diagnostics serve` reads.
    const short = runApp(NO_SAMPLE, SHORT_APP);
    const collector = await collect(short.stdout + runApp({}).stdout);
    expect(collector.windows.snapshot().length).toBeGreaterThan(0);
    expect(collector.spans.snapshot()).toHaveLength(2);
    expect(collector.ignored).toBe(0);
  }, 120_000);
});
