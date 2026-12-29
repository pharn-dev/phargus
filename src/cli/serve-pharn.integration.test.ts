import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, openEvents, parseSse, tempDir, URL_LINE, waitFor } from '../../test/support.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import { schemaErrors, startIntake, type Intake } from '../pharn/fixtures/intake.js';
import { main, type MainIo } from './main.js';

// CORE-524: `pharn-node-diagnostics serve` sends error groups to pharn.dev only when PHARN_NODE_DIAGNOSTICS_PHARN_KEY is set,
// shows the link's drop counter on its `counts:` line, and never prints the key. CORE-1141: it warns
// at start when the key is set without a repository root.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'serve'].join('-');
const INPUT_ENDED = 'input ended; still serving the collected data (Ctrl-C to stop)';
const TIMEOUT_MS = 20_000;
const NO_REPO_ROOT_WARNING =
  'warning: PHARN_NODE_DIAGNOSTICS_PHARN_KEY is set without --repo-root (or PHARN_NODE_DIAGNOSTICS_REPO_ROOT): error frames are sent with no file or line, so pharn.dev cannot match an error to the commit or pull request that caused it, or to a fix run';

afterAll(cleanup, 60_000);

const intakes: Intake[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(intakes.splice(0).map((intake) => intake.close()));
});

function writeCapture(first: readonly object[] = []): string {
  const path = join(tempDir('pharn-node-diagnostics-serve-pharn-'), 'capture.ndjson');
  const now = Date.now();
  const lines = [0, 1, 2].map((n) =>
    encodeNdjsonLine({
      type: 'error',
      pid: 7,
      timestamp: now - 1000 + n,
      origin: 'uncaught',
      class: 'RangeError',
      message: 'the secret message',
      frames: [{ file: '/srv/app/dist/app.js', line: 2, column: 1, function: 'boot' }],
    }),
  );
  writeFileSync(path, [...first.map(encodeNdjsonLine), ...lines].join(''));
  return path;
}

type Served = { lines: string[]; exited: Promise<number>; stop: () => Promise<number> };

function serve(argv: readonly string[], env: NodeJS.ProcessEnv): Served {
  const signals = new EventEmitter();
  const lines: string[] = [];
  const io: MainIo = {
    env,
    stdin: () => new PassThrough(),
    output: () => new PassThrough(),
    signals,
    write: (text) => lines.push(text),
    forceExit: (code) => {
      throw new Error(`forced exit ${String(code)}: ${lines.join('\n')}`);
    },
    stdout: () => undefined,
  };
  const exited = main(argv, io);
  return {
    lines,
    exited,
    stop: () => {
      signals.emit('SIGTERM');
      return exited;
    },
  };
}

async function served(
  env: NodeJS.ProcessEnv,
  flags: readonly string[] = [],
  first: readonly object[] = [],
): Promise<string[]> {
  const run = serve(['serve', '--port', '0', ...flags, writeCapture(first)], env);
  await waitFor(
    () => run.lines.includes(INPUT_ENDED),
    TIMEOUT_MS,
    () => run.lines.join('\n'),
  );
  expect(await run.stop()).toBe(0);
  return run.lines;
}

describe('pharn-node-diagnostics serve and the pharn.dev link', () => {
  it('with no key, fetch is never called and the counts line has no pharn field', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const lines = await served({});
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toMatch(/pharn/);
    // CORE-1141: no key, no warning about the missing repository root.
    expect(lines.filter((line) => /repo-root|^warning/i.test(line))).toEqual([]);
  }, 30_000);

  it('with a key, sends the error groups at shutdown and counts no drop', async () => {
    const intake = await startIntake();
    intakes.push(intake);
    const lines = await served({
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
    });
    expect(lines).toContain(
      `sending error groups to ${new URL(intake.url).origin} (PHARN_NODE_DIAGNOSTICS_PHARN_KEY is set): class, code, origin, frames, commit and counts, never messages`,
    );
    expect(intake.requests).toHaveLength(1);
    const body = JSON.parse(intake.requests[0]?.body ?? '') as unknown;
    expect(schemaErrors(body)).toEqual([]);
    expect(body).toMatchObject({ groups: [{ class: 'RangeError', count: 3, origin: 'uncaught' }] });
    expect(intake.requests[0]?.body).not.toContain('the secret message');
    expect(intake.requests[0]?.headers['authorization']).toBe(`Bearer ${KEY}`);
    expect(lines.at(-1)).toMatch(/ pharn\.dropped=0$/);
    expect(lines.join('\n')).not.toContain(KEY);
  }, 30_000);

  it("with schema version 2, sends the app's Node.js version from its header line, not its own (CORE-1129)", async () => {
    const intake = await startIntake();
    intakes.push(intake);
    await served(
      {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
        PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION: '2',
      },
      [],
      [{ type: 'header', pid: 7, nodeVersion: '18.19.1' }],
    );
    expect(intake.requests).toHaveLength(1);
    const body = JSON.parse(intake.requests[0]?.body ?? '') as unknown;
    expect(schemaErrors(body, 2)).toEqual([]);
    expect(body).toMatchObject({ runtime: { name: 'node', version: '18.19.1' } });
    expect(process.versions.node).not.toBe('18.19.1');
  }, 30_000);

  it('refuses another schema version with exit 2, naming the variable', async () => {
    const run = serve(['serve', '--port', '0', writeCapture()], {
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION: '3',
    });
    expect(await run.exited).toBe(2);
    expect(run.lines.join('\n')).toMatch(
      /PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION: pharn: schemaVersion must be 1 or 2/,
    );
  }, 30_000);

  it('with a key and no repository root, warns exactly once', async () => {
    const intake = await startIntake();
    intakes.push(intake);
    const lines = await served({
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
    });
    expect(lines.filter((line) => /repo-root|^warning/i.test(line))).toEqual([
      NO_REPO_ROOT_WARNING,
    ]);
    // At start: before the input has been read.
    expect(lines.indexOf(NO_REPO_ROOT_WARNING)).toBeLessThan(lines.indexOf(INPUT_ENDED));
  }, 30_000);

  it.each(['--repo-root', 'PHARN_NODE_DIAGNOSTICS_REPO_ROOT'])(
    'with a key and %s, does not warn',
    async (source) => {
      const intake = await startIntake();
      intakes.push(intake);
      const root = tempDir('pharn-node-diagnostics-serve-pharn-root-');
      const env = {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
      };
      const lines =
        source === '--repo-root'
          ? await served(env, ['--repo-root', root])
          : await served({ ...env, PHARN_NODE_DIAGNOSTICS_REPO_ROOT: root });
      expect(intake.requests).toHaveLength(1);
      expect(lines.filter((line) => /repo-root|^warning/i.test(line))).toEqual([]);
    },
    30_000,
  );

  it('shows a batch sent with no in-app frame to a dashboard client, though no window follows it', async () => {
    const intake = await startIntake();
    intakes.push(intake);
    // Only intervals are faked (the exporter's 10 s and the dashboard's 15 s heartbeat).
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const run = serve(['serve', '--port', '0', writeCapture()], {
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
    });
    await waitFor(
      () => run.lines.includes(INPUT_ENDED),
      TIMEOUT_MS,
      () => run.lines.join('\n'),
    );
    const events = await openEvents(Number(URL_LINE.exec(run.lines.join('\n'))?.[1]));
    const pharnEvents = (): unknown[] =>
      parseSse(events.body())
        .filter(({ event }) => event === 'pharn')
        .map(({ data }) => JSON.parse(data.join('\n')) as unknown);
    expect(pharnEvents()).toEqual([]);
    await waitFor(
      () => {
        vi.advanceTimersByTime(15_000);
        return pharnEvents().length > 0;
      },
      TIMEOUT_MS,
      'the pharn event',
    );
    expect(pharnEvents()[0]).toEqual({ noInAppFrames: 1 });
    expect(await run.stop()).toBe(0);
  }, 30_000);

  it('with the endpoint down, the drop counter rises and the failure is reported once', async () => {
    const intake = await startIntake();
    await intake.close();
    const lines = await served({
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
    });
    expect(lines.at(-1)).toMatch(/ pharn\.dropped=3$/);
    expect(lines.filter((line) => line.startsWith('pharn.dev link:'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain(KEY);
  }, 30_000);

  it('refuses an http address that is not loopback with exit 2, quoting neither the key nor the address', async () => {
    const run = serve(['serve', '--port', '0', writeCapture()], {
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: 'http://intake.example/api/v1/errors?token=abc',
    });
    expect(await run.exited).toBe(2);
    const text = run.lines.join('\n');
    expect(text).toMatch(/PHARN_NODE_DIAGNOSTICS_PHARN_URL/);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('intake.example');
  }, 30_000);
});
