import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, tempDir } from '../../test/support.js';

// CORE-1928: the package once had a link to a hosted service. No file that ships names its address, its
// two entry points are gone, and no current document sends a reader there.

const ADDRESS = /pharn\.dev/i;
const HOSTED = /pharn\.dev|observatory/i;

/** Every file below `dir`, `/`-separated from the repository root. */
function filesIn(dir: string): string[] {
  return readdirSync(join(repoRoot, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(repoRoot, join(entry.parentPath, entry.name)).split(sep).join('/'));
}

function filesNaming(pattern: RegExp, files: readonly string[]): string[] {
  return files.filter((file) => pattern.test(readFileSync(file, 'utf8')));
}

const absolute = (files: readonly string[]): string[] => files.map((file) => join(repoRoot, file));

afterAll(cleanup, 60_000);

describe('the package after the hosted link', () => {
  // What `files` in package.json ships, plus what npm always adds. The built files hold the sources in
  // their source maps, comments included.
  const shipped = [...filesIn('dist'), 'README.md', 'LICENSE', 'package.json'];

  it('no shipped file names the address of the hosted service', () => {
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      files: string[];
    };
    expect(manifest.files).toEqual(['dist']);
    expect(shipped.length).toBeGreaterThan(300);
    expect(shipped.some((file) => file.endsWith('.js.map'))).toBe(true);
    expect(filesNaming(ADDRESS, absolute(shipped))).toEqual([]);
  });

  it('finds an address planted in a copy of a shipped file, so the check above can fail', () => {
    const planted = join(tempDir('pharn-node-diagnostics-planted-address-'), 'serve.js');
    copyFileSync(join(repoRoot, 'dist', 'esm', 'cli', 'serve.js'), planted);
    expect(filesNaming(ADDRESS, [planted])).toEqual([]);
    appendFileSync(planted, "\nconst URL = 'https://pharn.dev/api';\n");
    expect(filesNaming(ADDRESS, [planted])).toEqual([planted]);
  });

  it.each(['pharn', 'observatory'])('pharn-node-diagnostics/%s does not load', (subpath) => {
    const specifier = JSON.stringify(`pharn-node-diagnostics/${subpath}`);
    for (const [type, load] of [
      ['module', `await import(${specifier})`],
      ['commonjs', `require(${specifier})`],
    ] as const) {
      const run = spawnSync(process.execPath, [`--input-type=${type}`, '-e', load], {
        cwd: repoRoot,
        env: cliEnv(),
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(run.status, type).toBe(1);
      expect(run.stderr, type).toContain('ERR_PACKAGE_PATH_NOT_EXPORTED');
    }
  });
});

describe('the documents after the hosted link', () => {
  // History keeps its words: the changelog, the decisions and the reviews.
  const documents = [
    ...readdirSync(repoRoot).filter((name) => name.endsWith('.md') && name !== 'CHANGELOG.md'),
    ...[
      'docs',
      'bench',
      'examples',
      '.github',
      '.agents',
      '.claude-plugin',
      'plugins',
      'agent-skills',
    ]
      .flatMap(filesIn)
      .filter((file) => /\.(?:md|mjs|js|json|ya?ml|ts)$/.test(file))
      .filter((file) => !/^docs\/(?:decisions|reviews)\//.test(file))
      .filter((file) => !/^agent-skills\/(?:\.cache|dist|evals\/results)\//.test(file)),
  ];

  it('no current document or skill names the hosted service', () => {
    for (const name of ['README.md', 'CLAUDE.md', 'docs/API.md', 'examples/nextjs-app/README.md']) {
      expect(documents).toContain(name);
    }
    expect(documents.some((file) => basename(file) === 'SKILL.md')).toBe(true);
    const naming = documents.filter((file) => {
      const text = readFileSync(join(repoRoot, file), 'utf8');
      // The address for reports about conduct is a mailbox, not the service.
      return HOSTED.test(text.replaceAll('support@pharn.dev', ''));
    });
    expect(naming).toEqual([]);
  });

  it('each decision about the link says at its top that it was dropped', () => {
    const decisions = readdirSync(join(repoRoot, 'docs', 'decisions')).filter((name) =>
      /^000[123]-/.test(name),
    );
    expect(decisions).toHaveLength(3);
    for (const name of decisions) {
      const head = readFileSync(join(repoRoot, 'docs', 'decisions', name), 'utf8').slice(0, 400);
      expect(head, name).toMatch(/removed in 0\.10\.0 \(CORE-1928\)/);
    }
  });
});
