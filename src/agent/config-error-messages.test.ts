import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { earlyErrorTarget } from './auto-start.js';
import { defaultAgentConfig, loadAgentConfig, PharnNodeDiagnosticsConfigError } from './config.js';

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharn-node-diagnostics-config-errors-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('agent config — errorMessages', () => {
  it('is off by default, and PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES or the config file turns it on', async () => {
    const cwd = await makeTempDir();
    expect(defaultAgentConfig.errorMessages).toBe(false);
    expect((await loadAgentConfig(cwd, {})).errorMessages).toBe(false);
    for (const [text, value] of [
      ['1', true],
      ['true', true],
      ['0', false],
      ['false', false],
    ] as const) {
      const config = await loadAgentConfig(cwd, { PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES: text });
      expect(config.errorMessages).toBe(value);
    }
    await writeFile(
      path.join(cwd, 'pharn-node-diagnostics.config.json'),
      '{"errorMessages": true}',
    );
    expect((await loadAgentConfig(cwd, {})).errorMessages).toBe(true);
  });

  it('rejects a value that is not a boolean', async () => {
    const cwd = await makeTempDir();
    await expect(
      loadAgentConfig(cwd, { PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES: 'yes' }),
    ).rejects.toThrow(PharnNodeDiagnosticsConfigError);
    await writeFile(
      path.join(cwd, 'pharn-node-diagnostics.config.json'),
      '{"errorMessages": "yes"}',
    );
    await expect(loadAgentConfig(cwd, {})).rejects.toThrow(/errorMessages: expected a boolean/);
  });
});

describe('agent — where an error goes before the config file is read', () => {
  it('the output the environment names, else stdout, unless a config file may name another', async () => {
    const cwd = await makeTempDir();
    expect(earlyErrorTarget({}, {}, cwd)).toMatchObject({
      output: 'stdout',
      includeMessage: false,
    });
    expect(
      earlyErrorTarget({ output: '/tmp/out.ndjson', errorMessages: true }, {}, cwd),
    ).toMatchObject({ output: '/tmp/out.ndjson', includeMessage: true });
    expect(earlyErrorTarget({}, { PHARN_NODE_DIAGNOSTICS_CONFIG: 'x.json' }, cwd)).toBeUndefined();
    await writeFile(path.join(cwd, 'pharn-node-diagnostics.config.json'), '{}');
    expect(earlyErrorTarget({}, {}, cwd)).toBeUndefined();
    expect(earlyErrorTarget({ output: 'stdout' }, {}, cwd)).toMatchObject({ output: 'stdout' });
  });
});
