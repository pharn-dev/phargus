import { existsSync, readFileSync } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  cliEnv,
  diagnostics,
  startNode,
  STARTUP_TIMEOUT_MS,
  tempDir,
  waitFor,
  type Proc,
} from '../../test/support.js';

// CORE-1134 AC1: two processes, each with the built agent. Service A calls service B with both HTTP
// clients of Node.js, and one trace covers both processes when B's host is allowed.

const SERVICE = `
import 'pharn-node-diagnostics/agent';
import { createServer, get } from 'node:http';
const { CALLS } = process.env;
const clients = {
  '/http': (url) => new Promise((resolve, reject) => {
    get(url, { agent: false }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
  }),
  '/fetch': async (url) => { await (await fetch(url)).text(); },
};
const server = createServer(async (req, res) => {
  if (CALLS !== undefined) await clients[req.url](CALLS + req.url);
  res.end('ok');
});
server.listen(0, '127.0.0.1', () => console.log('port=' + server.address().port));
`;

const INBOUND_TRACE = '0af7651916cd43dd8448eb211c80319c';
const INBOUND_PARENT = 'b7ad6b7169203331';

const dir = tempDir('pharn-node-diagnostics-outbound-ac1-');

type Span = Record<string, unknown>;
type Service = { port: number; run: Proc; spans(): Span[] };

async function startService(name: string, env: Record<string, string>): Promise<Service> {
  const output = join(dir, `${name}.ndjson`);
  const run = startNode(
    ['--input-type=module', '-e', SERVICE],
    cliEnv({
      PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
      PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50',
      ...env,
    }),
  );
  await waitFor(
    () => /port=\d+\n/.test(run.stdout()),
    STARTUP_TIMEOUT_MS,
    () => diagnostics(run),
  );
  return {
    port: Number(/port=(\d+)/.exec(run.stdout())?.[1]),
    run,
    spans: () =>
      (existsSync(output) ? readFileSync(output, 'utf8') : '')
        .split('\n')
        // The last element is empty, or a line still being written.
        .slice(0, -1)
        .map((line) => JSON.parse(line) as Span)
        .filter((line) => line['type'] === 'span'),
  };
}

let b: Service;
let allowed: Service;
let byDefault: Service;

beforeAll(async () => {
  b = await startService('b', {});
  const calls = { CALLS: `http://127.0.0.1:${String(b.port)}` };
  allowed = await startService('a-allowed', {
    ...calls,
    PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS: '127.0.0.1',
  });
  byDefault = await startService('a-default', calls);
}, 90_000);

afterAll(cleanup, 60_000);

/** What one request to `a` left behind: A's two spans, and the span of the request B received. */
async function call(
  a: Service,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ server: Span; client: Span; remote: Span }> {
  const before = { a: a.spans().length, b: b.spans().length };
  await new Promise<void>((resolve, reject) => {
    get({ host: '127.0.0.1', port: a.port, path, agent: false, headers }, (res) => {
      res.resume();
      res.on('end', resolve);
    }).on('error', reject);
  });
  await waitFor(
    () => a.spans().length >= before.a + 2 && b.spans().length >= before.b + 1,
    10_000,
    () => `the spans of ${path}\n${diagnostics(a.run)}`,
  );
  const spans = a.spans().slice(before.a);
  const remote = b.spans().slice(before.b);
  expect(spans).toHaveLength(2);
  expect(remote).toHaveLength(1);
  const client = spans.find((span) => span['kind'] === 'client');
  const server = spans.find((span) => span['kind'] === undefined);
  return { server: server as Span, client: client as Span, remote: remote[0] as Span };
}

describe.each(['/http', '/fetch'])('AC1: a call between two services, %s', (path) => {
  it('is one trace in both processes: A’s request, A’s call, B’s request', async () => {
    const { server, client, remote } = await call(allowed, path);
    expect(server['traceId']).toMatch(/^[0-9a-f]{32}$/);
    expect(client['traceId']).toBe(server['traceId']);
    expect(remote['traceId']).toBe(server['traceId']);
    expect(Object.hasOwn(server, 'parentSpanId')).toBe(false);
    expect(client['parentSpanId']).toBe(server['spanId']);
    expect(remote['parentSpanId']).toBe(client['spanId']);
    expect(new Set([server, client, remote].map((span) => span['spanId'])).size).toBe(3);
    expect(remote['pid']).not.toBe(client['pid']);
  }, 20_000);

  it('continues the trace A was called in', async () => {
    const { server, client, remote } = await call(allowed, path, {
      traceparent: `00-${INBOUND_TRACE}-${INBOUND_PARENT}-01`,
    });
    for (const span of [server, client, remote]) expect(span['traceId']).toBe(INBOUND_TRACE);
    expect(server['parentSpanId']).toBe(INBOUND_PARENT);
    expect(client['parentSpanId']).toBe(server['spanId']);
    expect(remote['parentSpanId']).toBe(client['spanId']);
  }, 20_000);

  it('sends B nothing by default: B starts its own trace', async () => {
    const { server, client, remote } = await call(byDefault, path);
    expect(client['traceId']).toBe(server['traceId']);
    expect(client['parentSpanId']).toBe(server['spanId']);
    expect(remote['traceId']).not.toBe(server['traceId']);
    expect(Object.hasOwn(remote, 'parentSpanId')).toBe(false);
  }, 20_000);
});
