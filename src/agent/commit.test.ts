import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createAgentExport } from './auto-start.js';
import { COMMIT_VARIABLES, isCommit, readCommit } from './commit.js';
import { readConfigEnv } from './config.js';
import type { AgentSample } from './sampler-controller.js';

const SHA = 'fa1eade47b73733d6312d5abfad33ce9e4068081';

describe('readCommit', () => {
  it('reads PHARGUS_COMMIT, lowercased, ahead of every platform variable', () => {
    expect(
      readCommit({ PHARGUS_COMMIT: SHA.toUpperCase(), VERCEL_GIT_COMMIT_SHA: 'abcdef1' }),
    ).toEqual({ commit: SHA, ignored: 0, variable: 'PHARGUS_COMMIT' });
  });

  it.each(COMMIT_VARIABLES.slice(1))('falls back to %s when PHARGUS_COMMIT is not set', (name) => {
    expect(readCommit({ [name]: SHA })).toEqual({ commit: SHA, ignored: 0, variable: name });
  });

  it('takes the first platform variable of the list when several are set', () => {
    expect(readCommit({ HEROKU_SLUG_COMMIT: 'abcdef1', RENDER_GIT_COMMIT: SHA }).commit).toBe(SHA);
  });

  it('records nothing and counts nothing with no variable set, or only empty ones', () => {
    expect(readCommit({})).toEqual({ ignored: 0 });
    expect(
      readCommit({ PHARGUS_COMMIT: '', GITHUB_SHA: SHA, K_REVISION: 'svc-00001-abc' }),
    ).toEqual({ ignored: 0 });
  });

  it.each([
    ['not-a-sha', 'not-a-sha'],
    ['10,000 characters', 'a'.repeat(10_000)],
    ['6 characters', 'abcdef'],
    ['41 characters', 'a'.repeat(41)],
    ['a sha with a newline', `${SHA}\n`],
  ])('ignores and counts %s, without falling through to the next variable', (_label, value) => {
    expect(readCommit({ PHARGUS_COMMIT: value, VERCEL_GIT_COMMIT_SHA: SHA })).toEqual({
      ignored: 1,
      variable: 'PHARGUS_COMMIT',
    });
  });

  it('accepts 7 to 40 hexadecimal characters only', () => {
    expect(isCommit('abcdef1')).toBe(true);
    expect(isCommit(SHA)).toBe(true);
    expect(isCommit('ABCDEF1')).toBe(true);
    expect(isCommit('abcdefg')).toBe(false);
    expect(isCommit(1234567)).toBe(false);
  });

  it('PHARGUS_COMMIT is not an unknown config variable and does not change the config', () => {
    const warnings: string[] = [];
    expect(readConfigEnv({ PHARGUS_COMMIT: SHA }, '/', (m) => warnings.push(m))).toEqual({});
    expect(warnings).toEqual([]);
    readConfigEnv({ PHARGUS_NOPE: '1' }, '/', (m) => warnings.push(m));
    expect(warnings[0]).toContain('PHARGUS_COMMIT');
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

/** The lines the agent's output wiring writes for a commit reading and one sample. */
async function linesFor(
  reading: Parameters<ReturnType<typeof createAgentExport>['exportHeader']>[0],
) {
  const destination = new PassThrough();
  const chunks: Buffer[] = [];
  destination.on('data', (chunk: Buffer) => chunks.push(chunk));
  const output = createAgentExport(destination, { queueBound: 16 }, () => ({
    spans: [],
    dropped: 0,
  }));
  output.exportHeader(reading);
  output.exportSample(SAMPLE);
  await output.stop();
  return Buffer.concat(chunks).toString('utf8');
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
    const [first] = (await linesFor({ ignored: 1, variable: 'PHARGUS_COMMIT' })).split('\n');
    expect(JSON.parse(first ?? '')).toEqual({ ...writer, commitIgnored: 1 });
  });

  it('names the Node.js version with no commit and nothing ignored, before the sample alone', async () => {
    const output = await linesFor({ ignored: 0 });
    const line = JSON.stringify({ ...SAMPLE, pid: process.pid, dropped: { samples: 0, spans: 0 } });
    expect(output).toBe(`${JSON.stringify(writer)}\n${line}\n`);
  });
});
