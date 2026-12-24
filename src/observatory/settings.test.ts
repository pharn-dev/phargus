import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { readSettings } from './settings.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'phargus-observatory-settings-')));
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
    expect(read({ PHARGUS_PHARN_KEY: KEY })).toEqual({
      settings: { key: KEY, schemaVersion: 1, repoRoot: root },
      reports: [],
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  it('reads the address, schema version, commit, repository root and folder', () => {
    const { settings, reports } = read({
      PHARGUS_PHARN_KEY: KEY,
      PHARGUS_PHARN_URL: URL_WITH_PATH,
      PHARGUS_PHARN_SCHEMA_VERSION: '2',
      PHARGUS_COMMIT: 'ABCDEF1',
      PHARGUS_REPO_ROOT: '..',
      PHARGUS_REPO_SUBDIR: 'apps/api',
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

  it.each([{}, { PHARGUS_PHARN_KEY: '' }])('without a key (%o) says so once', (env) => {
    const { settings, reports } = read(env as Record<string, string>);
    expect(settings).toBeUndefined();
    expect(reports).toEqual([
      'PHARGUS_PHARN_KEY is not set: the observatory is off and nothing is sent',
    ]);
  });

  it.each([
    { PHARGUS_PHARN_KEY: `${KEY} with spaces` },
    { PHARGUS_PHARN_KEY: KEY, PHARGUS_PHARN_URL: 'http://example.test/private-path' },
    { PHARGUS_PHARN_KEY: KEY, PHARGUS_PHARN_URL: 'https://user:private-path@example.test/' },
    { PHARGUS_PHARN_KEY: KEY, PHARGUS_PHARN_URL: 'private-path' },
    { PHARGUS_PHARN_KEY: KEY, PHARGUS_PHARN_SCHEMA_VERSION: 'private-path' },
  ])('refuses a setting it cannot use, without quoting it (case %#)', (env) => {
    const { settings, reports } = read(env as Record<string, string>);
    expect(settings).toBeUndefined();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatch(/^cannot use PHARGUS_PHARN_KEY, PHARGUS_PHARN_URL or /);
    expect(reports[0]).not.toContain(KEY);
    expect(reports[0]).not.toContain('private-path');
  });

  it('falls back to the working directory when PHARGUS_REPO_ROOT is not a directory', () => {
    const { settings, reports } = read({ PHARGUS_PHARN_KEY: KEY, PHARGUS_REPO_ROOT: 'missing' });
    expect(settings?.repoRoot).toBe(root);
    expect(reports).toEqual([
      'warning: PHARGUS_REPO_ROOT is not a directory that can be read; using the working directory',
    ]);
  });
});
