import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultAgentConfig, loadAgentConfig } from './config.js';

const VALID_NAMES =
  'PHARN_NODE_DIAGNOSTICS_INTERVAL_MS, PHARN_NODE_DIAGNOSTICS_OUTPUT, PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES, PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND, PHARN_NODE_DIAGNOSTICS_ENABLED, PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER, PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES, PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL, PHARN_NODE_DIAGNOSTICS_TRACEPARENT_HOSTS, PHARN_NODE_DIAGNOSTICS_OUTBOUND_TARGETS, PHARN_NODE_DIAGNOSTICS_CONFIG, PHARN_NODE_DIAGNOSTICS_COMMIT';

const dirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pharn-node-diagnostics-config-unknown-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('agent config — unknown PHARN_NODE_DIAGNOSTICS_* variables (F-09)', () => {
  it('warns once per unknown variable, naming it, and ignores it', async () => {
    const cwd = await makeTempDir();
    const warnings: string[] = [];
    const config = await loadAgentConfig(
      cwd,
      { PHARN_NODE_DIAGNOSTICS_FOO: '1', PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '250' },
      { onWarning: (message) => warnings.push(message) },
    );
    expect(config).toEqual({ ...defaultAgentConfig, intervalMs: 250 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('PHARN_NODE_DIAGNOSTICS_FOO');
    expect(warnings[0]).not.toContain('did you mean');
  });

  it('lists the valid variable names, not a guess, for a likely typo', async () => {
    const cwd = await makeTempDir();
    const warnings: string[] = [];
    await loadAgentConfig(
      cwd,
      { PHARN_NODE_DIAGNOSTICS_OUTPT: 'none', PHARN_NODE_DIAGNOSTICS_INTERVAL: '5' },
      { onWarning: (message) => warnings.push(message) },
    );
    expect(warnings).toEqual([
      'ignoring unknown environment variable PHARN_NODE_DIAGNOSTICS_OUTPT; valid names: ' +
        VALID_NAMES,
      'ignoring unknown environment variable PHARN_NODE_DIAGNOSTICS_INTERVAL; valid names: ' +
        VALID_NAMES,
    ]);
    expect(warnings.join()).not.toContain('did you mean');
    expect(VALID_NAMES).toContain('PHARN_NODE_DIAGNOSTICS_OUTPUT');
    expect(VALID_NAMES).toContain('PHARN_NODE_DIAGNOSTICS_INTERVAL_MS');
  });

  it('PHARN_NODE_DIAGNOSTICS_INTERVL_MS=5 gives one warning that lists the valid variable names', async () => {
    const cwd = await makeTempDir();
    const warnings: string[] = [];
    const config = await loadAgentConfig(
      cwd,
      { PHARN_NODE_DIAGNOSTICS_INTERVL_MS: '5' },
      { onWarning: (message) => warnings.push(message) },
    );
    expect(config).toEqual(defaultAgentConfig);
    expect(warnings).toEqual([
      `ignoring unknown environment variable PHARN_NODE_DIAGNOSTICS_INTERVL_MS; valid names: ${VALID_NAMES}`,
    ]);
  });

  it("ignores the CLI's PHARN_NODE_DIAGNOSTICS_TOKEN, PHARN_NODE_DIAGNOSTICS_DEBUG, PHARN_NODE_DIAGNOSTICS_REPO_ROOT and PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR silently", async () => {
    const cwd = await makeTempDir();
    const warnings: string[] = [];
    const config = await loadAgentConfig(
      cwd,
      {
        PHARN_NODE_DIAGNOSTICS_TOKEN: 'secret',
        PHARN_NODE_DIAGNOSTICS_DEBUG: '1',
        PHARN_NODE_DIAGNOSTICS_REPO_ROOT: '/app',
        PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR: 'apps/web',
        PHARN_NODE_DIAGNOSTICS_FOO: '1',
      },
      { onWarning: (message) => warnings.push(message) },
    );
    expect(config).toEqual(defaultAgentConfig);
    expect(warnings).toEqual([
      `ignoring unknown environment variable PHARN_NODE_DIAGNOSTICS_FOO; valid names: ${VALID_NAMES}`,
    ]);
  });

  it('names a removed link variable (CORE-1928) as unknown, never its value', async () => {
    const cwd = await makeTempDir();
    const warnings: string[] = [];
    const config = await loadAgentConfig(
      cwd,
      { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: 'test-key' },
      { onWarning: (message) => warnings.push(message) },
    );
    expect(config).toEqual(defaultAgentConfig);
    expect(warnings).toEqual([
      `ignoring unknown environment variable PHARN_NODE_DIAGNOSTICS_PHARN_KEY; valid names: ${VALID_NAMES}`,
    ]);
  });

  it('treats PHARN_NODE_DIAGNOSTICS_CONFIG as a known variable: no warning, no config key', async () => {
    const cwd = await makeTempDir();
    await writeFile(path.join(cwd, 'pinned.json'), JSON.stringify({ intervalMs: 250 }));
    const warnings: string[] = [];
    const config = await loadAgentConfig(
      cwd,
      { PHARN_NODE_DIAGNOSTICS_CONFIG: 'pinned.json' },
      { onWarning: (message) => warnings.push(message) },
    );
    expect(config).toEqual({ ...defaultAgentConfig, intervalMs: 250 });
    expect(warnings).toEqual([]);
  });

  it('lists PHARN_NODE_DIAGNOSTICS_CONFIG among the valid names for a likely typo of it', async () => {
    const cwd = await makeTempDir();
    const warnings: string[] = [];
    await loadAgentConfig(
      cwd,
      { PHARN_NODE_DIAGNOSTICS_CONFG: 'pinned.json' },
      { onWarning: (message) => warnings.push(message) },
    );
    expect(warnings).toEqual([
      'ignoring unknown environment variable PHARN_NODE_DIAGNOSTICS_CONFG; valid names: ' +
        VALID_NAMES,
    ]);
    expect(warnings.join()).not.toContain('did you mean');
    expect(VALID_NAMES).toContain('PHARN_NODE_DIAGNOSTICS_CONFIG');
  });

  it('still fails on an invalid value for a known variable', async () => {
    const cwd = await makeTempDir();
    await expect(
      loadAgentConfig(
        cwd,
        { PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND: 'lots' },
        { onWarning: () => undefined },
      ),
    ).rejects.toThrow(/PHARN_NODE_DIAGNOSTICS_QUEUE_BOUND/);
  });
});
