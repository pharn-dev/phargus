import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultAgentConfig, loadAgentConfig, PhargusConfigError } from './config.js';

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'phargus-config-spans-with-otel-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('agent config — spansWithOtel (CORE-1133)', () => {
  it('is off by default, and PHARGUS_SPANS_WITH_OTEL or the config file turns it on', async () => {
    const cwd = await makeTempDir();
    expect(defaultAgentConfig.spansWithOtel).toBe(false);
    expect((await loadAgentConfig(cwd, {})).spansWithOtel).toBe(false);
    for (const [text, value] of [
      ['1', true],
      ['true', true],
      ['0', false],
      ['false', false],
    ] as const) {
      const config = await loadAgentConfig(cwd, { PHARGUS_SPANS_WITH_OTEL: text });
      expect(config.spansWithOtel).toBe(value);
    }
    await writeFile(path.join(cwd, 'phargus.config.json'), '{"spansWithOtel": true}');
    expect((await loadAgentConfig(cwd, {})).spansWithOtel).toBe(true);
    const config = await loadAgentConfig(cwd, { PHARGUS_SPANS_WITH_OTEL: '0' });
    expect(config.spansWithOtel).toBe(false);
  });

  it('rejects a value that is not a boolean', async () => {
    const cwd = await makeTempDir();
    await expect(loadAgentConfig(cwd, { PHARGUS_SPANS_WITH_OTEL: 'yes' })).rejects.toThrow(
      PhargusConfigError,
    );
    await writeFile(path.join(cwd, 'phargus.config.json'), '{"spansWithOtel": "yes"}');
    await expect(loadAgentConfig(cwd, {})).rejects.toThrow(/spansWithOtel: expected a boolean/);
  });
});
