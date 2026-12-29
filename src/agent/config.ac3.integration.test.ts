import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

type ConfigModuleUnderTest = {
  loadAgentConfig(cwd: string, env: Readonly<Record<string, string | undefined>>): Promise<unknown>;
};

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharn-node-diagnostics-config-ac3-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function messageOfFailure(
  loadAgentConfig: ConfigModuleUnderTest['loadAgentConfig'],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  let caught: unknown;
  let resolved = false;
  try {
    await loadAgentConfig(cwd, env);
    resolved = true;
  } catch (error: unknown) {
    caught = error;
  }
  expect(resolved).toBe(false);
  expect(caught).toBeInstanceOf(Error);
  return (caught as Error).message;
}

describe('agent config — AC-3', () => {
  it('AC-3: every invalid source fails with an error naming the source and the key', async () => {
    const { loadAgentConfig } = (await import('./config.js')) as unknown as ConfigModuleUnderTest;

    // 1. pharn-node-diagnostics.config.json that is not valid JSON
    const invalidJsonDir = await makeTempDir();
    await writeFile(
      path.join(invalidJsonDir, 'pharn-node-diagnostics.config.json'),
      '{ "intervalMs": 100,',
      'utf8',
    );
    const invalidJsonMessage = await messageOfFailure(loadAgentConfig, invalidJsonDir, {});
    expect(invalidJsonMessage).toContain('pharn-node-diagnostics.config.json');

    // 2. pharn-node-diagnostics.config.json with an unknown key foo
    const unknownKeyDir = await makeTempDir();
    await writeFile(
      path.join(unknownKeyDir, 'pharn-node-diagnostics.config.json'),
      JSON.stringify({ foo: 1 }),
      'utf8',
    );
    const unknownKeyMessage = await messageOfFailure(loadAgentConfig, unknownKeyDir, {});
    expect(unknownKeyMessage).toContain('pharn-node-diagnostics.config.json');
    expect(unknownKeyMessage).toContain('foo');

    // 3. pharn-node-diagnostics.config.json setting the queue bound to 0
    const zeroBoundDir = await makeTempDir();
    await writeFile(
      path.join(zeroBoundDir, 'pharn-node-diagnostics.config.json'),
      JSON.stringify({ queueBound: 0 }),
      'utf8',
    );
    const zeroBoundMessage = await messageOfFailure(loadAgentConfig, zeroBoundDir, {});
    expect(zeroBoundMessage).toContain('pharn-node-diagnostics.config.json');
    expect(zeroBoundMessage).toContain('queueBound');

    // 4. PHARN_NODE_DIAGNOSTICS_INTERVAL_MS set to "abc"
    const badIntervalDir = await makeTempDir();
    const badIntervalMessage = await messageOfFailure(loadAgentConfig, badIntervalDir, {
      PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: 'abc',
    });
    expect(badIntervalMessage).toContain('PHARN_NODE_DIAGNOSTICS_INTERVAL_MS');
    expect(badIntervalMessage).toContain('intervalMs');

    // 5. PHARN_NODE_DIAGNOSTICS_ENABLED set to "yes"
    const badEnabledDir = await makeTempDir();
    const badEnabledMessage = await messageOfFailure(loadAgentConfig, badEnabledDir, {
      PHARN_NODE_DIAGNOSTICS_ENABLED: 'yes',
    });
    expect(badEnabledMessage).toContain('PHARN_NODE_DIAGNOSTICS_ENABLED');
    expect(badEnabledMessage).toContain('enabled');
  });
});
