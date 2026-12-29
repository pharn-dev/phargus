import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, tempDir } from '../../test/support.js';
import { parseSpanRecord } from '../collector/record-guard.js';
import type { SpanRecord } from '../collector/index.js';
import { toOtlpTraces } from '../otel/index.js';

// CORE-1134 AC2, the other half of privacy-markers.integration.test.ts: with PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1
// the built agent records where outgoing requests went, so the absence checked there means something.

const HOST = 'customer-marker.internal';
const PATH = '/accounts/path-marker';
const QUERY = 'query-marker';

// A raw TCP server as the target: an HTTP server here would write a span of its own with the path.
const APP = `
import dns from 'node:dns';
import { createServer, get } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import 'pharn-node-diagnostics/agent';
const { HOST, PATH, QUERY } = process.env;
const { lookup } = dns;
dns.lookup = (name, options, callback) => lookup(name === HOST ? '127.0.0.1' : name, options, callback);
const target = createTcpServer((socket) => {
  socket.on('error', () => {});
  socket.once('data', () => socket.end('HTTP/1.1 200 OK\\r\\ncontent-length: 0\\r\\nconnection: close\\r\\n\\r\\n'));
});
await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
const url = 'http://' + HOST + ':' + target.address().port + PATH + '?' + QUERY + '=1';
const send = (to) => new Promise((resolve, reject) => {
  get(to, { agent: false }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
});
const app = createServer(async (_req, res) => {
  try {
    await send(url);
    await (await fetch(url)).text();
    res.end('ok');
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
});
await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
await send('http://127.0.0.1:' + app.address().port + '/app');
await delay(300);
process.exit(0);
`;

const output = join(tempDir('pharn-node-diagnostics-outbound-targets-'), 'agent.ndjson');
let text = '';
let spans: SpanRecord[] = [];

beforeAll(() => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', APP], {
    cwd: repoRoot,
    env: cliEnv({
      HOST,
      PATH,
      QUERY,
      PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
      PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '50',
      PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS: '1',
    }),
    encoding: 'utf8',
    timeout: 45_000,
  });
  expect(result.status, result.stderr).toBe(0);
  text = readFileSync(output, 'utf8');
  spans = text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => parseSpanRecord(JSON.parse(line)))
    .filter((span) => span !== undefined);
}, 60_000);
afterAll(cleanup, 60_000);

describe('the target of outgoing requests with PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS=1', () => {
  it('is in the agent’s file: the host without its port and the path without its query', () => {
    const clients = spans.filter((span) => span.kind === 'client');
    expect(clients).toHaveLength(2);
    for (const span of clients) {
      expect(span).toMatchObject({ name: `GET ${PATH}`, path: PATH, host: HOST, statusCode: 200 });
    }
    expect(text).not.toContain(QUERY);
  });

  it('is in an OTLP body on the default profile, and never on the metadata profile', () => {
    const byDefault = JSON.stringify(toOtlpTraces(spans));
    expect(byDefault).toContain(HOST);
    expect(byDefault).toContain(PATH);
    const metadata = JSON.stringify(toOtlpTraces(spans, { profile: 'metadata' }));
    expect(metadata).toContain('"kind":3');
    expect(metadata).not.toContain('marker');
  });
});
