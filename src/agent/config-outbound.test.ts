import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultAgentConfig, loadAgentConfig, PharnNodeDiagnosticsConfigError } from './config.js';

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharn-node-diagnostics-config-outbound-'));
  dirs.push(dir);
  return dir;
}

/** A directory whose pharn-node-diagnostics.config.json holds `config`. */
async function withFile(config: Record<string, unknown>): Promise<string> {
  const cwd = await makeTempDir();
  await writeFile(path.join(cwd, 'pharn-node-diagnostics.config.json'), JSON.stringify(config));
  return cwd;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('agent config: traceparentHosts (CORE-1134)', () => {
  it('names no host by default; the variable and the config file set it, and the variable wins', async () => {
    expect(defaultAgentConfig.traceparentHosts).toBe('');
    expect((await loadAgentConfig(await makeTempDir(), {})).traceparentHosts).toBe('');
    const cwd = await withFile({ traceparentHosts: 'api.internal' });
    expect((await loadAgentConfig(cwd, {})).traceparentHosts).toBe('api.internal');
    const env = { PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS: '' };
    expect((await loadAgentConfig(cwd, env)).traceparentHosts).toBe('');
  });

  it('takes host names, IPv4 addresses, IPv6 addresses in brackets and *, separated by commas', async () => {
    const cwd = await makeTempDir();
    for (const value of [
      '*',
      'localhost',
      'Api.Internal, 10.0.0.7 ,my_service',
      'a,,b,',
      '[::1]',
      '[2001:DB8::7], api.internal',
    ]) {
      const config = await loadAgentConfig(cwd, {
        PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS: value,
      });
      expect(config.traceparentHosts).toBe(value);
    }
  });

  it('rejects anything else, an IPv6 address in another form too, without repeating it: a URL can hold a password', async () => {
    const reason = /expected host names separated by commas, or \*/;
    const cwd = await makeTempDir();
    for (const value of [
      '*.internal',
      'http://user:secret@api.internal',
      'api.internal:8080',
      'api.internal/secret',
      'api.internal secret',
      '::1',
      'cafe:8080',
      '[::1]:8080',
      '[x]@evil.test',
      '[0:0:0:0:0:0:0:1]',
    ]) {
      const failed = loadAgentConfig(cwd, { PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS: value });
      await expect(failed, value).rejects.toThrow(PharnNodeDiagnosticsConfigError);
      await expect(failed, value).rejects.toThrow(reason);
      await expect(failed, value).rejects.not.toThrow(value);
    }
    for (const value of [['api.internal'], true, null]) {
      const failed = loadAgentConfig(await withFile({ traceparentHosts: value }), {});
      await expect(failed, String(value)).rejects.toThrow(reason);
    }
  });
});

describe('agent config: outboundTargets (CORE-1134)', () => {
  it('is off by default, and PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS or the config file turns it on', async () => {
    expect(defaultAgentConfig.outboundTargets).toBe(false);
    const cwd = await withFile({ outboundTargets: true });
    expect((await loadAgentConfig(cwd, {})).outboundTargets).toBe(true);
    const env = { PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS: '0' };
    expect((await loadAgentConfig(cwd, env)).outboundTargets).toBe(false);
  });

  it('rejects a value that is not a boolean', async () => {
    const env = { PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS: 'yes' };
    await expect(loadAgentConfig(await makeTempDir(), env)).rejects.toThrow(
      PharnNodeDiagnosticsConfigError,
    );
    await expect(loadAgentConfig(await withFile({ outboundTargets: 'yes' }), {})).rejects.toThrow(
      /outboundTargets: expected a boolean/,
    );
  });
});
