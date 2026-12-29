import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAgentConfig, PharnNodeDiagnosticsConfigError } from './config.js';

const FILE = 'pharn-node-diagnostics.config.json';
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), 'pharn-node-diagnostics-config-file-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

describe('agent config — file failures', () => {
  it.each(['[]', 'null', '1'])('refuses a file that holds %s', async (text) => {
    await writeFile(path.join(cwd, FILE), text);
    const failure: unknown = await loadAgentConfig(cwd, {}).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PharnNodeDiagnosticsConfigError);
    expect((failure as Error).message).toBe(
      `pharn-node-diagnostics config: ${FILE}: must contain a plain object`,
    );
  });

  it('says when the file cannot be accessed, with the cause', async () => {
    // A NUL byte is an error other than "not found" on every platform and for every user.
    const pinned = 'config\0.json';
    const failure: unknown = await loadAgentConfig(cwd, {
      PHARN_NODE_DIAGNOSTICS_CONFIG: pinned,
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PharnNodeDiagnosticsConfigError);
    expect((failure as Error).message).toMatch(/: cannot be accessed$/);
    expect((failure as Error).cause).toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
  });

  it('warns on stderr about an unknown variable when no warn function is given', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await loadAgentConfig(cwd, { PHARN_NODE_DIAGNOSTICS_NOPE: '1' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0]).toMatch(
      /^\[pharn-node-diagnostics\] warning: .*PHARN_NODE_DIAGNOSTICS_NOPE.*\n$/,
    );
  });
});
