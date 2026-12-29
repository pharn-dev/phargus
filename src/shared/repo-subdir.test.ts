import { describe, expect, it } from 'vitest';
import type { ErrorFrame } from '../agent/error-record.js';
import { errorSignature } from '../collector/error-signature.js';
import { symbolizationFieldsOf } from '../collector/error-symbolization.js';
import { SCHEMA_PATTERNS, toPayloadGroup } from '../pharn/payload.js';
import { repoSubdirPrefixer } from './repo-subdir.js';

// CORE-1148: the app's folder in the repository, put before every in-app frame path.

const PATH = new RegExp(SCHEMA_PATTERNS.path, 'u');

function frame(path?: string): ErrorFrame {
  const built = { file: '/srv/app/page.js', line: 1, column: 2 };
  return path === undefined ? { ...built, inApp: false } : { ...built, inApp: true, path };
}

/** The path `app/page.tsx` gets, and the warnings, for one setting. */
function apply(value: string | undefined): { path: string | undefined; warnings: string[] } {
  const warnings: string[] = [];
  const inRepo = repoSubdirPrefixer(value, (message) => warnings.push(message));
  return { path: inRepo([frame('app/page.tsx')])[0]?.path, warnings };
}

describe('repoSubdirPrefixer', () => {
  it.each([
    [undefined, ''],
    ['', ''],
    ['.', ''],
    ['./', ''],
    ['apps/web', 'apps/web/'],
    ['./apps/web', 'apps/web/'],
    ['apps/web/', 'apps/web/'],
    ['apps//web', 'apps/web/'],
    ['packages/@acme/web', 'packages/@acme/web/'],
    ['apps/(site)/[locale]/web-1_2.3+4~5', 'apps/(site)/[locale]/web-1_2.3+4~5/'],
    ['a'.repeat(200), `${'a'.repeat(200)}/`],
    // The folder is added also when the path already starts with it.
    ['app', 'app/'],
  ])('accepts %j as the prefix %j, and the payload accepts the path', (value, prefix) => {
    const { path, warnings } = apply(value);
    expect(path).toBe(`${prefix}app/page.tsx`);
    expect(path).toMatch(PATH);
    expect(warnings).toEqual([]);
  });

  it.each([
    '..',
    '../x',
    'apps/../web',
    'apps/web/..',
    '/',
    '/abs',
    'a'.repeat(201),
    'my app',
    ' apps/web',
    'apps/web\n',
    'apps/\u0007web',
    'apps\\web',
    'C:\\x',
    'C:/x',
    'aplikacje/żółw',
    'apps/@',
    'apps/@@acme',
  ])('refuses %j with one warning and leaves the path as it is', (value) => {
    const { path, warnings } = apply(value);
    expect(path).toBe('app/page.tsx');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR \(or --repo-subdir\) /);
    expect(warnings[0]).toContain(JSON.stringify(value.slice(0, 200)));
    expect(warnings[0]).not.toContain('\n');
  });

  it('accepts a folder name exactly when the payload does, for every ASCII character', () => {
    for (let code = 0; code < 128; code += 1) {
      const name = `a${String.fromCharCode(code)}b`;
      if (name === 'a/b') continue;
      expect(apply(name).warnings.length === 0, JSON.stringify(name)).toBe(
        PATH.test(`${name}/app/page.tsx`),
      );
    }
  });

  it('warns when it is created, not for each error', () => {
    const warnings: string[] = [];
    const inRepo = repoSubdirPrefixer('../x', (message) => warnings.push(message));
    expect(warnings).toHaveLength(1);
    inRepo([frame('a.ts')]);
    inRepo([frame('a.ts')]);
    expect(warnings).toHaveLength(1);
  });

  it('changes only the path of a frame that has one, and never the frames it is given', () => {
    const frames = [frame('a.ts'), frame()];
    const before = structuredClone(frames);
    const result = repoSubdirPrefixer('apps/web', () => undefined)(frames);
    expect(result).toEqual([{ ...frame('a.ts'), path: 'apps/web/a.ts' }, frame()]);
    expect(frames).toEqual(before);
  });

  it('takes the path from a frame it would make too long, and from no other frame', () => {
    // 'apps/web/' is 9 characters, so with it 503 make 512 and 504 make 513.
    const fits = 'a'.repeat(503);
    const inRepo = repoSubdirPrefixer('apps/web', () => undefined);
    const frames = inRepo([frame('b'.repeat(504)), frame(fits), frame('a.ts')]);
    expect(frames).toStrictEqual([frame(), frame(`apps/web/${fits}`), frame('apps/web/a.ts')]);

    // The collector takes every one of them, and would refuse a longer path.
    for (const each of frames) expect(symbolizationFieldsOf(each)).toBeDefined();
    expect(symbolizationFieldsOf(frame('a'.repeat(513)))).toBeUndefined();

    // The payload sends them as they are, under the signature a receiver computes from them.
    const group = toPayloadGroup({
      error: { class: 'Error', origin: 'handled', frames },
      count: 1,
      firstSeen: 1,
      lastSeen: 1,
    });
    expect(group?.frames.map((sent) => sent.inApp)).toEqual([false, true, true]);
    const sent = (group?.frames ?? []).map((each) => ({ file: '', line: 1, column: 1, ...each }));
    expect(group?.signature).toBe(errorSignature({ class: 'Error', frames: sent }).signature);
  });

  it('leaves a path of any length as it is without a folder', () => {
    const frames = [frame('a'.repeat(513))];
    expect(repoSubdirPrefixer(undefined, () => undefined)(frames)).toEqual(frames);
  });
});
