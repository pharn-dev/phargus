import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

type ConfigModuleUnderTest = {
  loadAgentConfig(
    cwd: string,
    env: Readonly<Record<string, string | undefined>>,
    options?: { onWarning?: (message: string) => void },
  ): Promise<unknown>;
  PharnNodeDiagnosticsConfigError: new (...args: never[]) => Error;
};

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharn-node-diagnostics-config-path-env-ac3-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

// A cwd whose own pharn-node-diagnostics.config.json is valid, so a fallback to the cwd lookup would resolve.
async function makeCwdWithValidConfig(): Promise<string> {
  const cwd = await makeTempDir();
  await writeFile(
    path.join(cwd, 'pharn-node-diagnostics.config.json'),
    JSON.stringify({ intervalMs: 333, queueBound: 55 }),
    'utf8',
  );
  return cwd;
}

async function expectPinRejects(cwd: string, pinned: string): Promise<void> {
  const mod = (await import('./config.js')) as unknown as ConfigModuleUnderTest;

  let caught: unknown;
  let resolvedWith: unknown;
  let resolved = false;
  try {
    resolvedWith = await mod.loadAgentConfig(
      cwd,
      { PHARN_NODE_DIAGNOSTICS_CONFIG: pinned },
      { onWarning: () => undefined },
    );
    resolved = true;
  } catch (error: unknown) {
    caught = error;
  }

  expect(resolved, `resolved with ${JSON.stringify(resolvedWith)}`).toBe(false);
  expect(caught).toBeInstanceOf(mod.PharnNodeDiagnosticsConfigError);
  expect((caught as Error).message).toContain('PHARN_NODE_DIAGNOSTICS_CONFIG');
}

describe('agent config path env — AC-3', () => {
  it('AC-3: an empty PHARN_NODE_DIAGNOSTICS_CONFIG rejects with a PharnNodeDiagnosticsConfigError naming PHARN_NODE_DIAGNOSTICS_CONFIG', async () => {
    const cwd = await makeCwdWithValidConfig();
    await expectPinRejects(cwd, '');
  });

  it('AC-3: a PHARN_NODE_DIAGNOSTICS_CONFIG path that does not exist rejects with a PharnNodeDiagnosticsConfigError naming PHARN_NODE_DIAGNOSTICS_CONFIG', async () => {
    const cwd = await makeCwdWithValidConfig();
    await expectPinRejects(cwd, 'missing.json');
  });

  it('AC-3: a PHARN_NODE_DIAGNOSTICS_CONFIG path that is a directory (dir.json) rejects with a PharnNodeDiagnosticsConfigError naming PHARN_NODE_DIAGNOSTICS_CONFIG', async () => {
    const cwd = await makeCwdWithValidConfig();
    await mkdir(path.join(cwd, 'dir.json'));
    await expectPinRejects(cwd, 'dir.json');
  });

  it('AC-3: a PHARN_NODE_DIAGNOSTICS_CONFIG path with an unsupported extension (settings.yaml) rejects with a PharnNodeDiagnosticsConfigError naming PHARN_NODE_DIAGNOSTICS_CONFIG', async () => {
    const cwd = await makeCwdWithValidConfig();
    await writeFile(path.join(cwd, 'settings.yaml'), 'intervalMs: 444\n', 'utf8');
    await expectPinRejects(cwd, 'settings.yaml');
  });
});
