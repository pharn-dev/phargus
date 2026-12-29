import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { readSettings } from './settings.js';

const root = realpathSync(
  mkdtempSync(join(tmpdir(), 'pharn-node-diagnostics-observatory-settings-')),
);
const KEY = ['test', 'key', 'settings'].join('-');
const URL_WITH_PATH = 'http://127.0.0.1:9/private-path';

afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function read(env: Record<string, string>) {
  const reports: string[] = [];
  const settings = readSettings(env, root, (message) => reports.push(message));
  return { settings, reports };
}

describe('readSettings', () => {
  it('needs only the key: the working directory is the repository root', () => {
    const fetched = vi.spyOn(globalThis, 'fetch');
    expect(read({ PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY })).toEqual({
      settings: { key: KEY, schemaVersion: 1, repoRoot: root },
      reports: [],
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  it('reads the address, schema version, commit, repository root and folder', () => {
    const { settings, reports } = read({
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: URL_WITH_PATH,
      PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION: '2',
      PHARN_NODE_DIAGNOSTICS_COMMIT: 'ABCDEF1',
      PHARN_NODE_DIAGNOSTICS_REPO_ROOT: '..',
      PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR: 'apps/api',
    });
    expect(reports).toEqual([]);
    expect(settings).toEqual({
      key: KEY,
      url: URL_WITH_PATH,
      schemaVersion: 2,
      commit: 'abcdef1',
      repoRoot: join(root, '..'),
      repoSubdir: 'apps/api',
    });
  });

  it.each([{}, { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: '' }])(
    'without a key (%o) says so once',
    (env) => {
      const { settings, reports } = read(env as Record<string, string>);
      expect(settings).toBeUndefined();
      expect(reports).toEqual([
        'PHARN_NODE_DIAGNOSTICS_PHARN_KEY is not set: the observatory is off and nothing is sent',
      ]);
    },
  );

  it.each([
    { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: `${KEY} with spaces` },
    {
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: 'http://example.test/private-path',
    },
    {
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: 'https://user:private-path@example.test/',
    },
    { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY, PHARN_NODE_DIAGNOSTICS_PHARN_URL: 'private-path' },
    {
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION: 'private-path',
    },
  ])('refuses a setting it cannot use, without quoting it (case %#)', (env) => {
    const { settings, reports } = read(env as Record<string, string>);
    expect(settings).toBeUndefined();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatch(
      /^cannot use PHARN_NODE_DIAGNOSTICS_PHARN_KEY, PHARN_NODE_DIAGNOSTICS_PHARN_URL or /,
    );
    expect(reports[0]).not.toContain(KEY);
    expect(reports[0]).not.toContain('private-path');
  });

  it('falls back to the working directory when PHARN_NODE_DIAGNOSTICS_REPO_ROOT is not a directory', () => {
    const { settings, reports } = read({
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_REPO_ROOT: 'missing',
    });
    expect(settings?.repoRoot).toBe(root);
    expect(reports).toEqual([
      'warning: PHARN_NODE_DIAGNOSTICS_REPO_ROOT is not a directory that can be read; using the working directory',
    ]);
  });
});
