import { hasSubscribers } from 'node:diagnostics_channel';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { startAgentOnce } from './auto-start.js';

const AGENT_KEY = Symbol.for('pharn-node-diagnostics.agent');
const START_CHANNEL = 'http.server.request.start';

type AgentGlobal = { [AGENT_KEY]?: true };

const dir = mkdtempSync(join(tmpdir(), 'pharn-node-diagnostics-auto-start-off-'));

afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as AgentGlobal)[AGENT_KEY];
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('startAgentOnce — off in the environment', () => {
  for (const [name, value] of [
    ['PHARN_NODE_DIAGNOSTICS_ENABLED', 'false'],
    ['PHARN_NODE_DIAGNOSTICS_ENABLED', '0'],
    ['PHARN_NODE_DIAGNOSTICS_OUTPUT', 'none'],
  ] as const) {
    it(`${name}=${value} returns without patching http.Server.prototype.emit or counting requests`, () => {
      vi.stubEnv(name, value);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        startAgentOnce();
        expect(Object.hasOwn(Server.prototype, 'emit')).toBe(false);
        expect(hasSubscribers(START_CHANNEL)).toBe(false);
        expect(stderr).not.toHaveBeenCalled();
      } finally {
        stderr.mockRestore();
      }
    });
  }
});

// After the cases above: once the emit wrapper is installed it stays, inert.
describe('startAgentOnce — off once the config file is read (CORE-1147)', () => {
  for (const [name, text, reported] of [
    ['disabled', JSON.stringify({ enabled: false }), 0],
    ['invalid', 'not json', 1],
  ] as const) {
    it(`a config file that is ${name} stops the request counter`, async () => {
      const config = join(dir, `${name}.json`);
      writeFileSync(config, text);
      vi.stubEnv('PHARN_NODE_DIAGNOSTICS_CONFIG', config);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        startAgentOnce();
        expect(hasSubscribers(START_CHANNEL)).toBe(true);
        await vi.waitFor(() => expect(hasSubscribers(START_CHANNEL)).toBe(false), 5000);
        await vi.waitFor(() => expect(stderr).toHaveBeenCalledTimes(reported), 5000);
      } finally {
        stderr.mockRestore();
      }
    });
  }
});
