import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BIN, repoRoot } from '../../test/support.js';
import { formatCounts } from '../cli/report.js';
import { BuiltinRuleId } from '../plugin-runner/index.js';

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
const VARIABLE = /\b(PHARN_NODE_DIAGNOSTICS_[A-Z0-9_]+)\b/g;
/** The ids of the bundled rules, which look like subpaths and are not. */
const RULE_NAMES = Object.values(BuiltinRuleId).map((id) =>
  id.replace(/^pharn-node-diagnostics\//, ''),
);
/** What follows `pharn-node-diagnostics/`, unless it is the rest of a bundled rule's id. */
const SUBPATH = new RegExp(
  String.raw`(?<![\w./@-])pharn-node-diagnostics\/(?!(?:${RULE_NAMES.join('|')})(?![a-z-]))([a-z][a-z-]*)`,
  'g',
);
/** A subpath that code or `node` loads. A bundled rule's id is not one. */
const LOADED =
  /(?:\bfrom|\bimport|\brequire\(|--import|--require)\s*\(?['"]?pharn-node-diagnostics\/([a-z][a-z-]*)/g;
/** A counter of the `counts:` line that `serve` prints. */
const COUNTER =
  /\b((?:collector|decoder|otlp)\.(?:rule[A-Z]\w*|ignored|invalid|oversized|foreign|sent|dropped))\b/g;

/** Options of `node`, `npm ci` and `git clone` that the setup recipes use. They are not ours to check. */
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
  '--include',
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

/** What follows a command on its line, up to the end of the code span or the next command in a pipe. */
const SERVE_COMMAND = /pharn-node-diagnostics serve\b([^`|\n]*)/g;
const HELPER_COMMAND = /pharn-node-diagnostics\.mjs\b([^`|\n]*)/g;

/** The options written after a command, with the files that hold them. */
function optionsAfter(command: RegExp, sources = texts): Map<string, string[]> {
  const tails = sources.flatMap(({ path, text }) =>
    [...text.matchAll(command)].map((match) => ({ path, text: match[1] ?? '' })),
  );
  return named(OPTION, tails);
}

const manifest = JSON.parse(read('package.json')) as {
  exports: Record<string, { import?: { types: string } }>;
  repository: { url: string };
  scripts: Record<string, string>;
  peerDependencies: Record<string, string>;
};
const subpaths = new Set(Object.keys(manifest.exports).map((key) => key.replace(/^\.\//, '')));

/**
 * The values a declaration file exports: functions, classes and constants, by the name an importer
 * uses. Types are left out, and so is every name that is only mentioned (a comment, an option).
 */
function exportedValues(file: string): Set<string> {
  const text = read(file);
  const names = new Set<string>();
  for (const match of text.matchAll(
    /^export declare (?:abstract )?(?:function|const|let|var|class|enum) ([A-Za-z_$][\w$]*)/gm,
  )) {
    names.add(match[1] ?? '');
  }
  for (const match of text.matchAll(/^export \{([^}]*)\}/gm)) {
    for (const item of (match[1] ?? '').split(',')) {
      const name = item.trim();
      if (name === '' || name.startsWith('type ')) continue;
      names.add(name.split(/\s+as\s+/).at(-1) ?? '');
    }
  }
  for (const match of text.matchAll(/^export \* from '(\.[^']+)\.js';$/gm)) {
    for (const name of exportedValues(join(dirname(file), `${match[1] ?? ''}.d.ts`))) {
      names.add(name);
    }
  }
  return names;
}

/** The values each subpath exports, by subpath. */
const exported = new Map(
  Object.entries(manifest.exports)
    .filter(([, target]) => target.import !== undefined)
    .map(([key, target]) => [key.replace(/^\.\//, ''), exportedValues(target.import?.types ?? '')]),
);

/** A name shaped like one of the package's functions, wherever a text uses it. */
const API_NAME =
  /\b((?:create|summarize|diff|load|run|take|sample|capture|validate|group|add|report|current|to)[A-Z][A-Za-z]*|errorSignature|requestMiddleware|errorMiddleware|errorHandler|exceptionFilter)\b/g;

/**
 * The variables the package reads: the agent's (its map, the config file one and the commit one) and
 * those `pharn-node-diagnostics serve --help` names. Not every such name in the sources: error codes
 * have the same prefix, and so do the variables 0.10.0 removed and still warns about.
 */
function packageVariables(): Set<string> {
  const config = read('src/agent/config.ts');
  const map = /const VARIABLES: [^=]*= \{([^}]*)\}/.exec(config)?.[1] ?? '';
  const single = [
    /const CONFIG_FILE_VARIABLE = '([A-Z0-9_]+)'/.exec(config)?.[1],
    /export const COMMIT_VARIABLE = '([A-Z0-9_]+)'/.exec(read('src/agent/commit.ts'))?.[1],
  ].filter((name) => name !== undefined);
  const help = execFileSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
  return new Set([...(map.match(VARIABLE) ?? []), ...single, ...(help.match(VARIABLE) ?? [])]);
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
    expect(helperOptions).not.toContain('--persist');
    expect(serveOptions).not.toContain('--project');
    const variables = packageVariables();
    for (const name of ['INTERVAL_MS', 'CONFIG', 'COMMIT', 'TOKEN', 'PERSIST']) {
      expect(variables).toContain(`PHARN_NODE_DIAGNOSTICS_${name}`);
    }
    // An error code and a variable 0.10.0 removed: both are in the sources, neither is read.
    expect(variables).not.toContain('PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT');
    expect(variables).not.toContain('PHARN_NODE_DIAGNOSTICS_PHARN_KEY');
    expect(exported.get('collector')).toContain('createCollector');
    expect(exported.get('collector')).not.toContain('CollectorOptions');
    expect([...exported.keys()]).toEqual(expect.arrayContaining(['otel', 'express', 'nestjs']));
  });

  it('every option is one of `pharn-node-diagnostics serve`, of the helper, or of node and git', () => {
    const found = named(OPTION);
    expect(found.size).toBeGreaterThan(20);
    expect(unknown(found, options)).toEqual([]);
  });

  it('an option written after `serve` is one of serve, and after the helper one of the helper', () => {
    const serve = optionsAfter(SERVE_COMMAND);
    const helper = optionsAfter(HELPER_COMMAND);
    expect([...serve.keys()]).toEqual(expect.arrayContaining(['--alert', '--persist']));
    expect(helper.size).toBeGreaterThan(8);
    expect(unknown(serve, serveOptions)).toEqual([]);
    expect(unknown(helper, helperOptions)).toEqual([]);
  });

  it('every variable is one the package reads', () => {
    const found = named(VARIABLE);
    expect(found.size).toBeGreaterThan(5);
    expect(unknown(found, new Set([...packageVariables(), ...USER_NAMED_VARIABLES]))).toEqual([]);
  });

  it('every subpath is in the package exports', () => {
    const found = named(SUBPATH);
    expect([...found.keys()]).toContain('agent');
    expect(unknown(found, subpaths)).toEqual([]);
  });

  it('nothing loads the id of a bundled rule as a subpath', () => {
    const loaded = named(LOADED);
    expect([...loaded.keys()]).toContain('agent');
    expect(unknown(loaded, subpaths)).toEqual([]);
  });

  it('every counter is one that `serve` prints', () => {
    const line = formatCounts({
      invalid: 0,
      oversized: 0,
      foreign: 0,
      ignored: 0,
      droppedEvents: 0,
      passthroughDropped: 0,
      droppedSamples: 0,
      droppedSpans: 0,
      ruleFailed: 0,
      ruleSkippedWindows: 0,
      otlpSent: 0,
      otlpDropped: 0,
    });
    const found = named(COUNTER);
    expect([...found.keys()]).toEqual(
      expect.arrayContaining(['collector.ignored', 'collector.ruleSkippedWindows', 'otlp.sent']),
    );
    expect([...found.keys()].filter((name) => !line.includes(` ${name}=`))).toEqual([]);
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
    // The Next.js item names the hook of the app that calls the function. It is Next.js's name.
    const frameworkNames = new Set(['onRequestError']);
    const missing = listed.filter(
      ([subpath, name]) => !frameworkNames.has(name) && exported.get(subpath)?.has(name) !== true,
    );
    expect(missing).toEqual([]);
  });

  it('every name shaped like a function of the package, in any text, is exported by a subpath', () => {
    // `errorMessages` is a config key, not a function.
    const everywhere = new Set([
      'errorMessages',
      ...[...exported.values()].flatMap((names) => [...names]),
    ]);
    const found = named(API_NAME);
    expect(found.size).toBeGreaterThan(20);
    expect(unknown(found, everywhere)).toEqual([]);
  });

  it('finds a name the package does not have, so the checks above can fail', () => {
    const planted = [
      {
        path: 'planted.md',
        text: [
          'Run `pharn-node-diagnostics serve --no-such-option` with PHARN_NODE_DIAGNOSTICS_NO_SUCH set,',
          'then import pharn-node-diagnostics/pharn and call createPharnExporter.',
          'Or `npx pharn-node-diagnostics serve --project . --token-env X | cat --port`,',
          'node scripts/pharn-node-diagnostics.mjs collect --persist x, with PHARN_NODE_DIAGNOSTICS_OTLP2_URL',
          'and PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT=5.',
          'The rule is "pharn-node-diagnostics/no-such-rule".',
          "import 'pharn-node-diagnostics/heap-growth';",
        ].join('\n'),
      },
    ];
    expect(unknown(named(OPTION, planted), options)).toEqual(['--no-such-option (planted.md)']);
    // A helper option on `serve`, and a serve option on the helper; the pipe ends the command.
    expect(unknown(optionsAfter(SERVE_COMMAND, planted), serveOptions)).toEqual([
      '--no-such-option (planted.md)',
      '--project (planted.md)',
      '--token-env (planted.md)',
    ]);
    expect(unknown(optionsAfter(HELPER_COMMAND, planted), helperOptions)).toEqual([
      '--persist (planted.md)',
    ]);
    expect(unknown(named(VARIABLE, planted), packageVariables())).toEqual([
      'PHARN_NODE_DIAGNOSTICS_NO_SUCH (planted.md)',
      'PHARN_NODE_DIAGNOSTICS_OTLP2_URL (planted.md)',
      'PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT (planted.md)',
    ]);
    const everywhere = new Set([...exported.values()].flatMap((names) => [...names]));
    expect(unknown(named(API_NAME, planted), everywhere)).toEqual([
      'createPharnExporter (planted.md)',
    ]);
    expect(unknown(named(SUBPATH, planted), subpaths)).toEqual([
      'pharn (planted.md)',
      'no-such-rule (planted.md)',
    ]);
    // The id of a bundled rule, loaded as if it were a subpath.
    expect(unknown(named(LOADED, planted), subpaths)).toEqual([
      'pharn (planted.md)',
      'heap-growth (planted.md)',
    ]);
  });
});

describe('the skills cover what 0.10 can do (CORE-1941)', () => {
  const setup = read(`${KNOWLEDGE}/setup.md`);

  it('name the ways to turn on a rule and the OTLP export in `serve`', () => {
    const serve = optionsAfter(SERVE_COMMAND);
    expect(serve.get('--rules')).toContain(`${KNOWLEDGE}/rules.md`);
    expect(serve.get('--rules')).toContain(
      `${PLUGIN_SKILLS}/pharn-node-diagnostics-rules/SKILL.md`,
    );
    expect(setup).toContain('--otlp-endpoint');
  });

  it('name the deoptimization view and the three opt-in agent settings in setup', () => {
    expect(setup).toContain('node --trace-deopt --import pharn-node-diagnostics/agent');
    for (const name of ['OUTBOUND_TARGETS', 'TRACEPARENT_HOSTS', 'SPANS_WITH_OTEL']) {
      expect(setup).toContain(`PHARN_NODE_DIAGNOSTICS_${name}=`);
    }
  });

  it('list every bundled rule', () => {
    const rules = read(`${KNOWLEDGE}/rules.md`);
    for (const id of Object.values(BuiltinRuleId)) {
      expect(rules).toContain(`| \`${id}\``);
    }
  });

  it('install a version of isolated-vm that the package accepts', () => {
    const major = /^\^(\d+)\./.exec(manifest.peerDependencies['isolated-vm'] ?? '')?.[1] ?? 'none';
    const found = named(/npm install (isolated-vm\S*?)(?=[`\s])/g);
    expect([...found.keys()]).toEqual([`isolated-vm@${major}`]);
  });

  it('build the package from main with the commands of docs/quick-start.md', () => {
    const blocks = [...setup.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map(
      (match) => match[1] ?? '',
    );
    const build = blocks.find((block) => block.startsWith('git clone')) ?? '';
    const quickStart = read('docs/quick-start.md');
    const lines = build.trimEnd().split('\n');
    // Without --branch it clones main, which has the version before npm and the tag do.
    expect(lines[0]).toMatch(/^git clone --depth 1 https:/);
    expect(lines[0]).toContain(` ${manifest.repository.url.replace(/^git\+/, '')} `);
    const steps = ['npm ci', 'npm pack'];
    // After the npm release that page can drop its source build; the skills keep theirs.
    if (quickStart.includes('git clone')) {
      const address = /git clone (\S+)/.exec(quickStart)?.[1] ?? 'no address';
      expect(lines[0]).toContain(address);
      for (const step of steps) expect(quickStart).toContain(`\n${step}\n`);
    }
    expect(lines.filter((line) => steps.includes(line))).toEqual(steps);
    // `npm pack` has to build: the repository holds no built files.
    expect(manifest.scripts['prepack']).toBe('npm run build');
    expect(lines.at(-1)).toMatch(/^npm install \S+\/pharn-node-diagnostics-\d+\.\d+\.\d+\.tgz$/);
  });
});
