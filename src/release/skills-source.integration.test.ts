import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BIN, repoRoot } from '../../test/support.js';

// CORE-1923: the five agent skills live in this repository and install from it. Nothing here points
// at the repository they came from, and they name no option, variable, subpath or function that this
// version of the package does not have.

const PLUGIN_SKILLS = 'plugins/pharn-node-diagnostics/skills';
const KNOWLEDGE = 'agent-skills/knowledge';
const HELPER = 'agent-skills/runtime/pharn-node-diagnostics.mjs';

const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');

/** What an agent reads: each skill's SKILL.md and the references the generator copies into the skills. */
const texts = [
  ...readdirSync(join(repoRoot, PLUGIN_SKILLS)).map((name) => `${PLUGIN_SKILLS}/${name}/SKILL.md`),
  ...readdirSync(join(repoRoot, KNOWLEDGE)).map((name) => `${KNOWLEDGE}/${name}`),
].map((path) => ({ path, text: read(path) }));

/** Each distinct match of `pattern`'s first group in the skill texts, with the files that hold it. */
function named(pattern: RegExp, sources = texts): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const { path, text } of sources) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1] ?? '';
      found.set(name, [...new Set([...(found.get(name) ?? []), path])]);
    }
  }
  return found;
}

/** `name (files)` for each name that is not in `known`. */
function unknown(found: Map<string, string[]>, known: ReadonlySet<string>): string[] {
  return [...found]
    .filter(([name]) => !known.has(name))
    .map(([name, paths]) => `${name} (${paths.join(', ')})`);
}

const OPTION = /(?<![\w-])(--[a-z][a-z0-9-]*)/g;
const VARIABLE = /\b(PHARN_NODE_DIAGNOSTICS_[A-Z][A-Z_]*)\b/g;
const SUBPATH = /(?<![\w./@-])pharn-node-diagnostics\/([a-z][a-z-]*)/g;

/** Options of `node` and `git clone` that the setup recipes use. They are not ours to check. */
const OTHER_TOOLS = [
  '--require',
  '--import',
  '--permission',
  '--allow-fs-read',
  '--allow-fs-write',
  '--allow-inspector',
  '--trace-deopt',
  '--branch',
  '--depth',
];
/** The helper's `--token-env` takes a variable the user names; the texts use this one as the example. */
const USER_NAMED_VARIABLES = ['PHARN_NODE_DIAGNOSTICS_DASHBOARD_TOKEN'];

const serveOptions = new Set(
  execFileSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' }).match(OPTION) ?? [],
);
/** The options the helper's own `parseArgs` call declares, quoted or not. */
const helperOptions = new Set(
  [...read(HELPER).matchAll(/^\s+'?([a-z][a-z-]*)'?: \{ type: '(?:string|boolean)'/gm)].map(
    (match) => `--${match[1] ?? ''}`,
  ),
);
const options = new Set([...serveOptions, ...helperOptions, ...OTHER_TOOLS]);

const manifest = JSON.parse(read('package.json')) as {
  exports: Record<string, { import?: { types: string } }>;
};
const subpaths = new Set(Object.keys(manifest.exports).map((key) => key.replace(/^\.\//, '')));

/** The declarations of a subpath's entry point, with those it re-exports with `export *`. */
function declarations(file: string): string {
  const text = read(file);
  const more = [...text.matchAll(/^export \* from '(\.[^']+)\.js';$/gm)].map((match) =>
    declarations(join(dirname(file), `${match[1] ?? ''}.d.ts`)),
  );
  return [text, ...more].join('\n');
}

/** The package's variables: every `PHARN_NODE_DIAGNOSTICS_*` name in the sources, tests left out. */
function sourceVariables(): Set<string> {
  const files = readdirSync(join(repoRoot, 'src'), { recursive: true, encoding: 'utf8' }).filter(
    (file) => file.endsWith('.ts') && !file.endsWith('.test.ts'),
  );
  return new Set(files.flatMap((file) => read(join('src', file)).match(VARIABLE) ?? []));
}

describe('nothing points at the repository the skills came from (CORE-1923)', () => {
  it('no tracked file names it', () => {
    // In two parts, so that this file does not name it either.
    const old = ['pharn-dev', 'skills'].join('/');
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
      .split('\0')
      .filter((path) => path !== '');
    expect(tracked).toContain('skills-lock.json');
    expect(tracked).toContain('.claude-plugin/marketplace.json');
    const naming = tracked.filter((path) => {
      try {
        return readFileSync(join(repoRoot, path)).includes(old);
      } catch {
        // A tracked file deleted in the working tree, or a link: nothing to read.
        return false;
      }
    });
    expect(naming).toEqual([]);
  });
});

describe('the skills name only what this version has (CORE-1923)', () => {
  it('reads the five skills and their references', () => {
    expect(texts.filter(({ path }) => path.endsWith('/SKILL.md'))).toHaveLength(5);
    expect(texts.map(({ path }) => path)).toContain(`${KNOWLEDGE}/compatibility.md`);
    expect(serveOptions).toContain('--rules');
    expect(helperOptions).toContain('--token-env');
    expect(helperOptions).toContain('--project');
  });

  it('every option is one of `pharn-node-diagnostics serve`, of the helper, or of node and git', () => {
    const found = named(OPTION);
    expect(found.size).toBeGreaterThan(20);
    expect(unknown(found, options)).toEqual([]);
  });

  it('every variable is one the package reads', () => {
    const found = named(VARIABLE);
    expect(found.size).toBeGreaterThan(5);
    expect(unknown(found, new Set([...sourceVariables(), ...USER_NAMED_VARIABLES]))).toEqual([]);
  });

  it('every subpath is in the package exports', () => {
    const found = named(SUBPATH);
    expect([...found.keys()]).toContain('agent');
    expect(unknown(found, subpaths)).toEqual([]);
  });

  it('every function the compatibility reference lists under a subpath is exported by it', () => {
    const lines = read(`${KNOWLEDGE}/compatibility.md`).split('\n');
    const listed: [string, string][] = [];
    for (const [label, subpath] of [
      ['Agent', 'agent'],
      ['Collector', 'collector'],
      ['Dashboard', 'dashboard'],
      ['Analyzer', 'analyzer'],
      ['Plugin runner', 'plugin-runner'],
      ['Next.js', 'nextjs'],
    ] as const) {
      const start = lines.findIndex((line) => line.startsWith(`- ${label}: `));
      expect(start, label).toBeGreaterThanOrEqual(0);
      const rest = lines.slice(start + 1);
      const end = rest.findIndex((line) => !line.startsWith('  '));
      const item = lines.slice(start, start + 1 + (end === -1 ? rest.length : end)).join(' ');
      // Option names sit inside braces and argument names inside parentheses: neither is an export.
      const names = item
        .slice(`- ${label}: `.length)
        .replace(/\{[^}]*\}/g, '')
        .replace(/\([^)]*\)/g, '')
        .match(/\b[A-Za-z]+[a-z][A-Z][A-Za-z]*\b/g);
      expect(names, label).not.toBeNull();
      for (const name of names ?? []) listed.push([subpath, name]);
    }
    expect(listed.length).toBeGreaterThan(20);
    expect(listed).toContainEqual(['agent', 'captureError']);
    const missing = listed.filter(([subpath, name]) => {
      const types = manifest.exports[`./${subpath}`]?.import?.types ?? '';
      return !new RegExp(`\\b${name}\\b`).test(declarations(types));
    });
    expect(missing).toEqual([]);
  });

  it('finds a name the package does not have, so the checks above can fail', () => {
    const planted = [
      {
        path: 'planted.md',
        text: 'Run `pharn-node-diagnostics serve --no-such-option` with PHARN_NODE_DIAGNOSTICS_NO_SUCH set, then import pharn-node-diagnostics/pharn.',
      },
    ];
    expect(unknown(named(OPTION, planted), options)).toEqual(['--no-such-option (planted.md)']);
    expect(unknown(named(VARIABLE, planted), sourceVariables())).toEqual([
      'PHARN_NODE_DIAGNOSTICS_NO_SUCH (planted.md)',
    ]);
    expect(unknown(named(SUBPATH, planted), subpaths)).toEqual(['pharn (planted.md)']);
  });
});
