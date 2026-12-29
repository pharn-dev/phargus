import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createAgentExport, type AgentExport } from './auto-start.js';
import { COMMIT_VARIABLES, isCommit, readCommit } from './commit.js';
import { readConfigEnv } from './config.js';
import type { AgentSample } from './sampler-controller.js';
import type { TraceSpan } from './span-buffer.js';

const SHA = 'fa1eade47b73733d6312d5abfad33ce9e4068081';

describe('readCommit', () => {
  it('reads PHARN_NODE_DIAGNOSTICS_COMMIT, lowercased, ahead of every platform variable', () => {
    expect(
      readCommit({
        PHARN_NODE_DIAGNOSTICS_COMMIT: SHA.toUpperCase(),
        VERCEL_GIT_COMMIT_SHA: 'abcdef1',
      }),
    ).toEqual({ commit: SHA, ignored: 0, variable: 'PHARN_NODE_DIAGNOSTICS_COMMIT' });
  });

  it.each(COMMIT_VARIABLES.slice(1))(
    'falls back to %s when PHARN_NODE_DIAGNOSTICS_COMMIT is not set',
    (name) => {
      expect(readCommit({ [name]: SHA })).toEqual({ commit: SHA, ignored: 0, variable: name });
    },
  );

  it('takes the first platform variable of the list when several are set', () => {
    expect(readCommit({ HEROKU_SLUG_COMMIT: 'abcdef1', RENDER_GIT_COMMIT: SHA }).commit).toBe(SHA);
  });

  it('records nothing and counts nothing with no variable set, or only empty ones', () => {
    expect(readCommit({})).toEqual({ ignored: 0 });
    expect(
      readCommit({
        PHARN_NODE_DIAGNOSTICS_COMMIT: '',
        GITHUB_SHA: SHA,
        K_REVISION: 'svc-00001-abc',
      }),
    ).toEqual({ ignored: 0 });
  });

  it.each([
    ['not-a-sha', 'not-a-sha'],
    ['10,000 characters', 'a'.repeat(10_000)],
    ['6 characters', 'abcdef'],
    ['41 characters', 'a'.repeat(41)],
    ['a sha with a newline', `${SHA}\n`],
  ])('ignores and counts %s, without falling through to the next variable', (_label, value) => {
    expect(
      readCommit({ PHARN_NODE_DIAGNOSTICS_COMMIT: value, VERCEL_GIT_COMMIT_SHA: SHA }),
    ).toEqual({
      ignored: 1,
      variable: 'PHARN_NODE_DIAGNOSTICS_COMMIT',
    });
  });

  it('accepts 7 to 40 hexadecimal characters only', () => {
    expect(isCommit('abcdef1')).toBe(true);
    expect(isCommit(SHA)).toBe(true);
    expect(isCommit('ABCDEF1')).toBe(true);
    expect(isCommit('abcdefg')).toBe(false);
    expect(isCommit(1234567)).toBe(false);
  });

  it('PHARN_NODE_DIAGNOSTICS_COMMIT is not an unknown config variable and does not change the config', () => {
    const warnings: string[] = [];
    expect(
      readConfigEnv({ PHARN_NODE_DIAGNOSTICS_COMMIT: SHA }, '/', (m) => warnings.push(m)),
    ).toEqual({});
    expect(warnings).toEqual([]);
    readConfigEnv({ PHARN_NODE_DIAGNOSTICS_NOPE: '1' }, '/', (m) => warnings.push(m));
    expect(warnings[0]).toContain('PHARN_NODE_DIAGNOSTICS_COMMIT');
  });
});

const SAMPLE: AgentSample = {
  timestamp: 1_700_000_000_000,
  eventLoop: { min: 0, max: 5, mean: 2, p50: 2, p99: 4 },
  memory: { heapUsed: 1, heapTotal: 2, rss: 3, external: 0, arrayBuffers: 0 },
  gc: {
    count: 0,
    totalPause: 0,
    maxPause: 0,
    kinds: { minor: 0, major: 0, incremental: 0, weakcb: 0 },
  },
  backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
};

const SPAN: TraceSpan = {
  traceId: 'a'.repeat(32),
  spanId: 'b'.repeat(16),
  name: 'GET /',
  method: 'GET',
  path: '/',
  statusCode: 200,
  startTimeMs: 1,
  durationNs: 1000,
};

type Reading = Parameters<AgentExport['exportHeader']>[0];

/** What the agent's output wiring writes, and drops, for a commit reading and then `write`. */
async function exported(
  reading: Reading,
  write: (output: AgentExport) => void,
  queueBound: number,
) {
  const destination = new PassThrough();
  const chunks: Buffer[] = [];
  destination.on('data', (chunk: Buffer) => chunks.push(chunk));
  const output = createAgentExport(destination, { queueBound }, () => ({
    spans: [SPAN],
    dropped: 0,
  }));
  output.exportHeader(reading);
  write(output);
  await output.stop();
  return { text: Buffer.concat(chunks).toString('utf8'), dropped: output.dropped };
}

/** The lines the agent's output wiring writes for a commit reading and one sample. */
async function linesFor(reading: Reading) {
  return (await exported(reading, (output) => output.exportSample(SAMPLE), 16)).text;
}

describe('the header line', () => {
  /** What every header line says: who writes, and on which Node.js. */
  const writer = { type: 'header', pid: process.pid, nodeVersion: process.versions.node };

  it('is the first line and names the commit, the Node.js version and the writer pid', async () => {
    const [first, second] = (await linesFor({ commit: SHA, ignored: 0 })).trimEnd().split('\n');
    expect(JSON.parse(first ?? '')).toEqual({ ...writer, commit: SHA });
    expect(JSON.parse(second ?? '')).toMatchObject({ timestamp: SAMPLE.timestamp });
  });

  it('counts an ignored value and carries no commit', async () => {
    const [first] = (
      await linesFor({ ignored: 1, variable: 'PHARN_NODE_DIAGNOSTICS_COMMIT' })
    ).split('\n');
    expect(JSON.parse(first ?? '')).toEqual({ ...writer, commitIgnored: 1 });
  });

  it('names the Node.js version with no commit and nothing ignored, before the sample alone', async () => {
    const output = await linesFor({ ignored: 0 });
    const line = JSON.stringify({
      ...SAMPLE,
      pid: process.pid,
      requests: 0,
      dropped: { samples: 0, spans: 0 },
    });
    expect(output).toBe(`${JSON.stringify(writer)}\n${line}\n`);
  });

  it('is not written with no commit and nothing ignored when no other line is', async () => {
    const nothing = { text: '', dropped: { samples: 0, spans: 0 } };
    expect(await exported({ ignored: 0 }, () => {}, 16)).toEqual(nothing);
  });

  it.each<[string, (output: AgentExport) => void, unknown[]]>([
    ['a sample', (output) => output.exportSample(SAMPLE), [undefined]],
    ['a span', (output) => output.flushSpans(), ['span']],
    ['a handled error', (output) => output.captureError(new Error('x')), ['error']],
    [
      'a tick with a span and a sample',
      (output) => {
        output.flushSpans();
        output.exportSample(SAMPLE);
      },
      [undefined, 'span'],
    ],
  ])(
    'with no commit comes once, before %s, and takes no slot of a queue of 1',
    async (_label, write, types) => {
      const { text, dropped } = await exported({ ignored: 0 }, write, 1);
      const lines = text
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines[0]).toEqual(writer);
      expect(lines.slice(1).map((line) => line['type'])).toEqual(types);
      expect(dropped).toEqual({ samples: 0, spans: 0 });
    },
  );
});
