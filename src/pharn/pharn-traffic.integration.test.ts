import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecord } from '../agent/error-record.js';
import { createCollector } from '../collector/index.js';
import {
  cleanup,
  cliEnv,
  diagnostics,
  makeSample,
  repoRoot,
  RUN_TIMEOUT_MS,
  startNode,
  tempDir,
  waitFor,
  waitForExit,
} from '../../test/support.js';
import { schemaErrors, startIntake, type Intake } from './fixtures/intake.js';
import { createPharnExporter, type PharnExporter } from './exporter.js';
import type { PharnPayload } from './payload.js';

// CORE-527: "no errors since the deploy" is good news only if requests arrived. The export carries,
// per commit, the requests the agent counted, and says nothing (rather than 0) about a process with no
// request data. For an older agent, which counts none, they are the spans the collector saw, with the
// spans the agent dropped, and a count with drops is marked as a lower bound (CORE-1147).

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'traffic'].join('-');
const COMMIT_A = 'aaaaaaa0123456789abcdef0123456789abcdef0';
const COMMIT_B = 'bbbbbbb0123456789abcdef0123456789abcdef0';
const T0 = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
const AGENT = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'auto.js')).href;
const AGENT_INDEX = pathToFileURL(join(repoRoot, 'dist', 'esm', 'agent', 'index.js')).href;
const OTEL_SDK = join(repoRoot, 'src', 'agent', 'fixtures', 'otel-sdk.cjs');

function sample(timestamp: number, droppedSpans = 0): Record<string, unknown> {
  return { ...makeSample(timestamp), pid: 7, dropped: { samples: 0, spans: droppedSpans } };
}

function spanLine(n: number): Record<string, unknown> {
  return {
    type: 'span',
    traceId: n.toString(16).padStart(32, '0'),
    spanId: n.toString(16).padStart(16, '0'),
    name: 'GET /users/42',
    method: 'GET',
    path: '/users/42',
    statusCode: 200,
    startTimeMs: T0 + 100,
    durationNs: 1_000_000,
  };
}

/** One process's lines: its header, `requests` spans, and samples around them. */
function run(commit: string, requests: number, droppedSpans = 0): unknown[] {
  const lines: unknown[] = [{ type: 'header', pid: 7, commit }, sample(T0)];
  for (let n = 0; n < requests; n += 1) lines.push({ ...spanLine(n), pid: 7 });
  lines.push(sample(T0 + 500, droppedSpans));
  return lines;
}

function errorLine(): ErrorRecord {
  return {
    type: 'error',
    pid: 7,
    timestamp: T0 + 200,
    origin: 'uncaught',
    class: 'TypeError',
    frames: [{ file: '/srv/app/dist/users.js', line: 10, column: 3, function: 'loadUser' }],
  };
}

const exporters: PharnExporter[] = [];
let intake: Intake;
beforeEach(async () => {
  intake = await startIntake();
});
afterEach(async () => {
  await Promise.all(exporters.splice(0).map((e) => e.close()));
  await intake.close();
});
afterAll(cleanup, 60_000);

function link(intervalMs = 3_600_000): PharnExporter {
  const created = createPharnExporter({ key: KEY, url: intake.url, intervalMs });
  exporters.push(created);
  return created;
}

function bodies(): PharnPayload[] {
  return intake.requests.map((request) => JSON.parse(request.body) as PharnPayload);
}

/** The `traffic` one export of `lines` sends, from a new collector; undefined when it sends none. */
async function trafficOf(lines: readonly unknown[]): Promise<PharnPayload['traffic']> {
  const before = intake.requests.length;
  const exporter = link();
  const collector = createCollector({ windowMs: 1000, capacity: 10 });
  collector.subscribe(exporter.listener);
  await collector.consume(Readable.from(lines));
  await exporter.flush();
  const body = bodies()[before];
  if (body === undefined) return undefined;
  expect(schemaErrors(body)).toEqual([]);
  expect(body.groups).toEqual([]);
  return body.traffic;
}

/** The lines as an agent from before the request counter wrote them. */
function withoutCounter(lines: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return lines.map((line) => {
    const old = { ...line };
    delete old['requests'];
    return old;
  });
}

describe('the pharn.dev export carries per-commit request counts (CORE-527)', () => {
  it('AC1: 1,000 requests on commit A and 500 on commit B export both counts, valid against the schema', async () => {
    const exporter = link();
    const collector = createCollector({ windowMs: 1000, capacity: 10, spanCapacity: 16 });
    collector.subscribe(exporter.listener);
    await collector.consume(Readable.from(run(COMMIT_A, 1000)));
    await collector.consume(Readable.from(run(COMMIT_B, 500)));
    await exporter.flush();

    expect(intake.requests).toHaveLength(1);
    const [body] = bodies();
    expect(schemaErrors(body)).toEqual([]);
    expect(body?.traffic).toEqual([
      { commit: COMMIT_A, requests: 1000, dropped: 0 },
      { commit: COMMIT_B, requests: 500, dropped: 0 },
    ]);
    // Counts only: nothing of a span (path, method, status) is sent.
    expect(intake.requests[0]?.body).not.toContain('/users/42');
    expect(intake.requests[0]?.body).not.toContain('GET');
  });

  it('AC2: a run with no errors exports the request count and an empty error list', async () => {
    const exporter = link();
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    collector.subscribe(exporter.listener);
    await collector.consume(Readable.from(run(COMMIT_A, 25)));
    await exporter.flush();

    const [body] = bodies();
    expect(schemaErrors(body)).toEqual([]);
    expect(body?.groups).toEqual([]);
    expect(body?.traffic).toEqual([{ commit: COMMIT_A, requests: 25, dropped: 0 }]);
    expect(exporter.sent).toBe(0);
    expect(exporter.dropped).toBe(0);
    // No error was sent, so none lacked an in-app frame.
    expect(exporter.noInAppFrames).toBe(0);
  });

  it('reports a commit with requests and no errors once per interval, with that interval’s count', async () => {
    const exporter = link(40);
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    collector.subscribe(exporter.listener);
    await collector.consume(Readable.from(run(COMMIT_A, 3)));
    await waitFor(() => intake.requests.length === 1, 5000, 'the first interval');
    await new Promise((resolve) => setTimeout(resolve, 200));
    // An interval with no requests and no errors sends nothing.
    expect(intake.requests).toHaveLength(1);
    await collector.consume(Readable.from(run(COMMIT_A, 2)));
    await waitFor(() => intake.requests.length === 2, 5000, 'the second interval');
    expect(bodies().map((b) => b.traffic)).toEqual([
      [{ commit: COMMIT_A, requests: 3, dropped: 0 }],
      [{ commit: COMMIT_A, requests: 2, dropped: 0 }],
    ]);
  });

  it('marks the count as a lower bound when the agent counted dropped spans', async () => {
    const exporter = link();
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    collector.subscribe(exporter.listener);
    await collector.consume(Readable.from(run(COMMIT_A, 64, 136)));
    await exporter.flush();

    const [body] = bodies();
    expect(schemaErrors(body)).toEqual([]);
    expect(body?.traffic).toEqual([
      { commit: COMMIT_A, requests: 64, dropped: 136, lowerBound: true },
    ]);
  });

  it('says "no request data" for a process with no requests: errors are sent without a traffic part', async () => {
    const exporter = link();
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    collector.subscribe(exporter.listener);
    await collector.consume(
      Readable.from([
        { type: 'header', pid: 7, commit: COMMIT_A },
        { ...sample(T0), requests: 0 },
        errorLine(),
      ]),
    );
    await exporter.flush();

    const [body] = bodies();
    expect(schemaErrors(body)).toEqual([]);
    expect(body?.groups).toHaveLength(1);
    expect(body).not.toHaveProperty('traffic');
  });

  it('AC3: with the span buffer forced to overflow, the real agent counts every request; without its counter the count is a lower bound', async () => {
    const dir = tempDir('pharn-node-diagnostics-pharn-traffic-');
    const app = join(dir, 'app.mjs');
    // 100 requests at once against a span buffer of 4 per 200 ms interval, then a pause long
    // enough for several samples to carry the agent's cumulative drop counter.
    writeFileSync(
      app,
      [
        "import { createServer, get } from 'node:http';",
        "const server = createServer((_req, res) => res.end('ok'));",
        "server.listen(0, '127.0.0.1', async () => {",
        '  const { port } = server.address();',
        '  const one = () => new Promise((resolve, reject) => {',
        "    get({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {",
        "      res.resume(); res.on('end', resolve);",
        "    }).on('error', reject);",
        '  });',
        '  await Promise.all(Array.from({ length: 100 }, one));',
        '  setTimeout(() => server.close(), 1500);',
        '});',
        '',
      ].join('\n'),
    );
    const child = startNode(
      ['--import', AGENT, app],
      cliEnv({
        PHARN_NODE_DIAGNOSTICS_COMMIT: COMMIT_A,
        PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER: '4',
        PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '200',
      }),
      dir,
    );
    const exit = await waitForExit(child, RUN_TIMEOUT_MS);
    expect(exit.code, diagnostics(child)).toBe(0);
    const lines = child
      .stdout()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(await trafficOf(lines)).toEqual([{ commit: COMMIT_A, requests: 100, dropped: 0 }]);

    const [traffic] = (await trafficOf(withoutCounter(lines))) ?? [];
    expect(traffic?.commit).toBe(COMMIT_A);
    expect(traffic?.lowerBound).toBe(true);
    expect(traffic?.dropped).toBeGreaterThan(0);
    // Every request is either counted or counted as dropped.
    expect((traffic?.requests ?? 0) + (traffic?.dropped ?? 0)).toBe(100);
  }, 60_000);

  it('CORE-1139: span lines without a pid (an older agent) are still counted', async () => {
    const exporter = link();
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    collector.subscribe(exporter.listener);
    const spans = Array.from({ length: 25 }, (_, n) => spanLine(n));
    await collector.consume(
      Readable.from([{ type: 'header', pid: 7, commit: COMMIT_A }, sample(T0), ...spans]),
    );
    await exporter.flush();
    expect(bodies()[0]?.traffic).toEqual([{ commit: COMMIT_A, requests: 25, dropped: 0 }]);
    expect(collector.ignored).toBe(0);
  });

  it('CORE-1127: two real processes on one stream: requests and errors are both counted for both, spans are kept for the followed pid only', async () => {
    const dir = tempDir('pharn-node-diagnostics-pharn-two-pids-');
    const app = join(dir, 'app.mjs');
    writeFileSync(
      app,
      [
        "import { readFileSync } from 'node:fs';",
        "import { createServer, get } from 'node:http';",
        `import { captureError } from ${JSON.stringify(AGENT_INDEX)};`,
        '// captureError does nothing until the agent has started: wait for a line with this pid.',
        'const started = () => {',
        '  try {',
        '    return readFileSync(process.env.PHARN_NODE_DIAGNOSTICS_OUTPUT, "utf8").includes(`"pid":${process.pid}`);',
        '  } catch {',
        '    return false; // The agent has not created its output file yet.',
        '  }',
        '};',
        'for (let i = 0; !started(); i += 1) {',
        "  if (i === 400) throw new Error('the agent did not start');",
        '  await new Promise((resolve) => setTimeout(resolve, 25));',
        '}',
        'const server = createServer((_req, res) => {',
        "  captureError(new Error('boom'));",
        "  res.end('ok');",
        '});',
        "server.listen(0, '127.0.0.1', async () => {",
        '  const { port } = server.address();',
        '  for (let i = 0; i < Number(process.argv[2]); i += 1) {',
        '    await new Promise((resolve, reject) => {',
        "      get({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {",
        "        res.resume(); res.on('end', resolve);",
        "      }).on('error', reject);",
        '    });',
        '  }',
        '  server.close();',
        '  setTimeout(() => {}, 250);',
        '});',
        '',
      ].join('\n'),
    );
    // Both agents append to one output file; this process opens it once, to read it.
    const stream = join(dir, 'stream.ndjson');
    const start = (requests: number): number => {
      const child = spawnSync(process.execPath, ['--import', AGENT, app, String(requests)], {
        cwd: dir,
        env: cliEnv({
          PHARN_NODE_DIAGNOSTICS_COMMIT: COMMIT_A,
          PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '25',
          PHARN_NODE_DIAGNOSTICS_OUTPUT: stream,
        }),
        encoding: 'utf8',
        timeout: RUN_TIMEOUT_MS,
      });
      expect(child.status, child.stderr).toBe(0);
      return child.pid;
    };
    const followed = start(3);
    const other = start(5);
    const lines = readFileSync(stream, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const count = (type: string, pid: number): number =>
      lines.filter((line) => line['type'] === type && line['pid'] === pid).length;
    expect([count('span', followed), count('error', followed)]).toEqual([3, 3]);
    expect([count('span', other), count('error', other)]).toEqual([5, 5]);

    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const skipped: unknown[] = [];
    const exporter = link();
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      onIgnored: (record, reason) => skipped.push([(record as { type?: string }).type, reason]),
    });
    collector.subscribe(exporter.listener);
    await collector.consume(Readable.from(lines));
    await exporter.flush();

    const [body] = bodies();
    expect(schemaErrors(body)).toEqual([]);
    expect(body?.traffic).toEqual([{ commit: COMMIT_A, requests: 8, dropped: 0 }]);
    expect(body?.groups.map((group) => group.count)).toEqual([8]);
    expect(collector.spans.snapshot().map((span) => span.pid)).toEqual([
      followed,
      followed,
      followed,
    ]);
    expect(skipped.filter((s) => (s as string[])[0] === 'span')).toEqual(
      Array.from({ length: 5 }, () => ['span', 'other-process']),
    );
    // Its errors and its header line are used, not skipped.
    expect(collector.ignored).toBe(
      lines.filter((line) => line['pid'] === other).length -
        count('error', other) -
        count('header', other),
    );
    expect(count('header', other)).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      'skipped samples and spans from 1 other process',
    );
    warn.mockRestore();
  }, 60_000);
});

describe('requests are counted by the agent, not from spans (CORE-1147)', () => {
  const REQUESTS = 1000;
  // Sends the requests to itself, then waits until its own output holds a whole sample line from after
  // them, and every span line. It does not read the counter, so a wrong count fails the test's own
  // assertion.
  const APP = [
    "import { readFileSync } from 'node:fs';",
    "import { Agent, createServer, get } from 'node:http';",
    'const [requests, spans] = process.argv.slice(2).map(Number);',
    'const written = (since) => {',
    '  try {',
    "    const text = readFileSync(process.env.PHARN_NODE_DIAGNOSTICS_OUTPUT, 'utf8');",
    '    return (',
    '      [...text.matchAll(/"timestamp":(\\d+),.*\\n/g)].some(([, at]) => Number(at) > since) &&',
    '      text.split(\'"type":"span"\').length - 1 === spans',
    '    );',
    '  } catch {',
    '    return false; // The agent has not created its output file yet.',
    '  }',
    '};',
    "const server = createServer((_req, res) => res.end('ok'));",
    "server.listen(0, '127.0.0.1', async () => {",
    '  const { port } = server.address();',
    '  const agent = new Agent({ keepAlive: true, maxSockets: 25 });',
    '  const one = () => new Promise((resolve, reject) => {',
    "    get({ host: '127.0.0.1', port, path: '/', agent }, (res) => {",
    "      res.resume(); res.on('end', resolve);",
    "    }).on('error', reject);",
    '  });',
    '  await Promise.all(Array.from({ length: requests }, one));',
    '  const served = Date.now();',
    '  for (let i = 0; !written(served); i += 1) {',
    "    if (i === 400) throw new Error('the agent did not write every line');",
    '    await new Promise((resolve) => setTimeout(resolve, 25));',
    '  }',
    '  agent.destroy();',
    '  server.close();',
    '});',
    '',
  ].join('\n');

  /** The lines the real agent writes while its process, started with `args`, serves the requests. */
  function capture(
    env: Record<string, string>,
    spans: number,
    args: string[] = [],
  ): Record<string, unknown>[] {
    const dir = tempDir('pharn-node-diagnostics-pharn-counter-');
    const app = join(dir, 'app.mjs');
    writeFileSync(app, APP);
    const output = join(dir, 'out.ndjson');
    const child = spawnSync(
      process.execPath,
      [...args, '--import', AGENT, app, String(REQUESTS), String(spans)],
      {
        cwd: dir,
        env: cliEnv({
          PHARN_NODE_DIAGNOSTICS_COMMIT: COMMIT_A,
          PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50',
          PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
          ...env,
        }),
        encoding: 'utf8',
        timeout: RUN_TIMEOUT_MS,
      },
    );
    expect(child.status, child.stderr).toBe(0);
    return readFileSync(output, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  let tracedLines: Record<string, unknown>[] | undefined;
  /** The run with tracing on, captured once. */
  const traced = (): Record<string, unknown>[] => (tracedLines ??= capture({}, REQUESTS));
  const isSpan = (line: Record<string, unknown>): boolean => line['type'] === 'span';
  const SERVED = [{ commit: COMMIT_A, requests: REQUESTS, dropped: 0 }];

  it('AC1: with tracing off, traffic equals the 1,000 requests served', async () => {
    const lines = capture({ PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER: '0' }, 0);
    expect(lines.filter(isSpan)).toEqual([]);
    expect(await trafficOf(lines)).toEqual(SERVED);
  }, 60_000);

  it('AC2: with tracing on, traffic is the same', async () => {
    expect(traced().filter(isSpan)).toHaveLength(REQUESTS);
    expect(await trafficOf(traced())).toEqual(SERVED);
  }, 60_000);

  it('AC3: with Pharn Node Diagnostics’s HTTP spans skipped, traffic is unchanged', async () => {
    expect(await trafficOf(traced().filter((line) => !isSpan(line)))).toEqual(SERVED);
  }, 60_000);

  it('CORE-1133: beside an OpenTelemetry SDK, traffic is the same', async () => {
    const lines = capture({}, 0, ['--require', OTEL_SDK]);
    expect(lines.filter(isSpan)).toEqual([]);
    expect(await trafficOf(lines)).toEqual(SERVED);
  }, 60_000);

  it('AC4: an agent without the counter: traffic still comes from spans', async () => {
    const lines = withoutCounter(traced());
    expect(lines.some((line) => 'requests' in line)).toBe(false);
    expect(await trafficOf(lines)).toEqual(SERVED);
  }, 60_000);

  it('counts the requests a clean exit reports only as spans, after spans were dropped', async () => {
    const dir = tempDir('pharn-node-diagnostics-pharn-exit-');
    const app = join(dir, 'app.mjs');
    // A burst past the span buffer, one sample line (after 1 s), then 2 requests and the end.
    writeFileSync(
      app,
      [
        "import { createServer, get } from 'node:http';",
        "const server = createServer((_req, res) => res.end('ok'));",
        "server.listen(0, '127.0.0.1', () => {",
        '  const { port } = server.address();',
        '  const serve = (count) => Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {',
        "    get({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {",
        "      res.resume(); res.on('end', resolve);",
        "    }).on('error', reject);",
        '  })));',
        '  serve(50).then(() => setTimeout(() => serve(2).then(() => server.close()), 1300));',
        '});',
        '',
      ].join('\n'),
    );
    const child = startNode(
      ['--import', AGENT, app],
      cliEnv({
        PHARN_NODE_DIAGNOSTICS_COMMIT: COMMIT_A,
        PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER: '4',
        PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '1000',
      }),
      dir,
    );
    const exit = await waitForExit(child, RUN_TIMEOUT_MS);
    expect(exit.code, diagnostics(child)).toBe(0);
    const lines = child
      .stdout()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    // The last sample line came before the last two requests: only their spans report them.
    const reported = lines.filter((line) => 'requests' in line).at(-1)?.['requests'];
    expect(reported).toBeLessThan(52);
    expect(await trafficOf(lines)).toEqual([{ commit: COMMIT_A, requests: 52, dropped: 0 }]);
  }, 60_000);
});
