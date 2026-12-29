import { hasSubscribers } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { startAgentOnce } from './auto-start.js';
import { runWithTrace } from './context.js';
import { configureClientTracing } from './http-client-tracing.js';
import { disable, drainSpans } from './http-tracing.js';
import { stopRequestCounter } from './request-counter.js';

// CORE-1134: when the auto-started agent watches outgoing requests, and where its settings come from.

const AGENT_KEY = Symbol.for('pharn-node-diagnostics.agent');
const CHANNELS = [
  'http.client.request.created',
  'http.client.response.finish',
  'http.client.request.error',
  'undici:request:create',
  'undici:request:headers',
  'undici:request:error',
];

const dir = mkdtempSync(join(tmpdir(), 'pharn-node-diagnostics-auto-start-outbound-'));

afterEach(() => {
  vi.unstubAllEnvs();
  disable();
  stopRequestCounter();
  configureClientTracing({});
  drainSpans();
  delete (globalThis as { [AGENT_KEY]?: true })[AGENT_KEY];
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function watched(): string[] {
  return CHANNELS.filter((name) => hasSubscribers(name));
}

/** Starts the agent with `env`, writing to its own file, and returns that file. */
function start(name: string, env: Record<string, string>): string {
  const output = join(dir, `${name}.ndjson`);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_OUTPUT', output);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_INTERVAL_MS', '3600000');
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value);
  }
  startAgentOnce();
  return output;
}

function configFile(name: string, config: Record<string, unknown>): string {
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(config));
  return file;
}

/** One traced request to a server of its own: its span's host, and whether the header arrived. */
async function outgoing(): Promise<{ host: string | undefined; header: boolean }> {
  let header = false;
  const server = createServer((req, res) => {
    header = req.headers.traceparent !== undefined;
    res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await runWithTrace(async () => (await fetch(`http://127.0.0.1:${String(port)}/`)).text());
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  const span = drainSpans().spans.find(({ kind }) => kind === 'client');
  return { host: span?.host, header };
}

describe('startAgentOnce and outgoing requests', () => {
  it.each([
    ['PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER', '0'],
    ['PHARN_NODE_DIAGNOSTICS_ENABLED', '0'],
  ])('%s=%s leaves them unwatched', (name, value) => {
    start('off', { [name]: value });
    expect(watched()).toEqual([]);
  });

  it.each([{ enabled: false }, { spanBuffer: 0 }])(
    'a config file with %o stops watching them once it is read',
    async (config) => {
      start('file-off', { PHARN_NODE_DIAGNOSTICS_CONFIG: configFile('off', config) });
      expect(watched()).toEqual(CHANNELS);
      await vi.waitFor(() => expect(watched()).toEqual([]), 5000);
    },
  );

  it('applies the environment’s settings at once, before the config file is read', async () => {
    start('env', {
      PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS: '127.0.0.1',
      PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS: '1',
    });
    expect(await outgoing()).toEqual({ host: '127.0.0.1', header: true });
  });

  it('applies the config file’s settings', async () => {
    const config = { traceparentHosts: '127.0.0.1', outboundTargets: true };
    const output = start('file', { PHARN_NODE_DIAGNOSTICS_CONFIG: configFile('on', config) });
    // The output is opened right after the settings are applied.
    await vi.waitFor(() => expect(existsSync(output)).toBe(true), 5000);
    expect(await outgoing()).toEqual({ host: '127.0.0.1', header: true });
  });

  it('records no host and sends no header by default', async () => {
    const output = start('default', {});
    await vi.waitFor(() => expect(existsSync(output)).toBe(true), 5000);
    expect(await outgoing()).toEqual({ host: undefined, header: false });
  });
});
