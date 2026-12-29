import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, repoRoot, tempDir } from '../../test/support.js';

// The agent skills read what the agent and the dashboard write. They hold their own copy of the
// record rules, so a record type added to the package must be added there too.

const run = promisify(execFile);
const SKILLS = ['diagnose', 'memory', 'rules', 'setup', 'verify'].map((name) =>
  join(repoRoot, 'plugins', 'pharn-node-diagnostics', 'skills', `pharn-node-diagnostics-${name}`),
);
const [SKILL = ''] = SKILLS;
const TIMEOUT_MS = 30_000;

interface Summary {
  counts: { spans: number; clientSpans: number; alerts: number };
  requests: { inPeriod: number; outsidePeriod: number; routes: { path: string }[] };
  quality: { invalidRecords: number };
  newSinceCommit: unknown[];
}

async function skill<T>(...args: string[]): Promise<T> {
  const script = join(SKILL, 'scripts', 'pharn-node-diagnostics.mjs');
  const { stdout } = await run(process.execPath, [script, ...args], { timeout: TIMEOUT_MS });
  return JSON.parse(stdout) as T;
}

const START = 1_700_000_000_000;
const lag = { min: 0, max: 5, mean: 1, p50: 1, p99: 5 };
const gc = { count: 0, totalPause: 0, maxPause: 0 };
const backpressure = { events: 0, totalStall: 0, maxStall: 0 };
const sample = (timestamp: number): object => ({
  timestamp,
  pid: 1,
  eventLoop: lag,
  memory: { heapUsed: 1, heapTotal: 1, rss: 1, external: 0, arrayBuffers: 0 },
  gc,
  backpressure,
  dropped: { samples: 0, spans: 0 },
});
const span = (extra: object): object => ({
  type: 'span',
  traceId: 'a'.repeat(32),
  spanId: 'b'.repeat(16),
  name: 'GET /x',
  method: 'GET',
  path: '/x',
  statusCode: 200,
  startTimeMs: START + 100,
  durationNs: 1_000_000,
  ...extra,
});
const ruleAlert = {
  kind: 'rule',
  state: 'firing',
  ruleId: 'pharn-node-diagnostics/event-loop-lag',
  count: 1,
  findings: [{ windowStart: START, message: 'slow' }],
  windowStart: START,
  windowEnd: START + 1000,
};

afterAll(cleanup, 60_000);

describe('agent skills read the records of this version', () => {
  it('requests the app sent are counted apart from the ones it served', async () => {
    const file = join(tempDir('pharn-node-diagnostics-skill-'), 'raw.ndjson');
    const records = [
      sample(START + 1000),
      sample(START + 2000),
      span({}),
      span({ kind: 'client', name: 'GET', path: '', statusCode: 0, aborted: true }),
    ];
    writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    const summary = await skill<Summary>('summarize', '--file', file);
    expect(summary.quality.invalidRecords).toBe(0);
    expect(summary.counts).toMatchObject({ spans: 2, clientSpans: 1 });
    expect(summary.requests).toMatchObject({ inPeriod: 1, outsidePeriod: 0 });
    expect(summary.requests.routes.map(({ path }) => path)).toEqual(['/x']);
  });

  it('a capture keeps a rule alert and still counts a broken event', async () => {
    const events: [string, unknown][] = [
      ['alert', ruleAlert],
      ['alert', { ...ruleAlert, findings: 'none' }],
    ];
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [event, data] of events) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    });
    await new Promise<void>((done) => {
      server.listen(0, '127.0.0.1', done);
    });
    try {
      const { port } = server.address() as AddressInfo;
      const out = join(tempDir('pharn-node-diagnostics-skill-'), 'capture');
      const url = `http://127.0.0.1:${String(port)}/events`;
      const { eventsPath, manifest } = await skill<{
        eventsPath: string;
        manifest: { events: number; quality: { invalidRecords: number } };
      }>('capture', '--url', url, '--out', out, '--duration-ms', '1000');
      expect(manifest).toMatchObject({ events: 1, quality: { invalidRecords: 1 } });
      const summary = await skill<Summary>('summarize', '--file', eventsPath);
      expect(summary.counts.alerts).toBe(1);
      expect(summary.newSinceCommit).toEqual([]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  // CORE-1928: the skills check the version and the exports of the installed package before anything else.
  it('doctor accepts this version of the package, with every export it needs', async () => {
    const { package: installed, exports } = await skill<{
      package: { version: string };
      exports: Record<string, string>;
    }>('doctor', '--project', repoRoot);
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(installed.version).toBe(manifest.version);
    expect(Object.keys(exports)).toContain('collector');
  });

  it('the scripts and the shared references are the same in all five skills', () => {
    const shared = [
      ...readdirSync(join(SKILL, 'scripts')).map((name) => join('scripts', name)),
      ...['compatibility.md', 'data.md', 'tools.md'].map((name) => join('references', name)),
    ];
    for (const name of shared) {
      const copies = SKILLS.map((dir) => readFileSync(join(dir, name), 'utf8'));
      expect(new Set(copies).size, name).toBe(1);
    }
  });
});
