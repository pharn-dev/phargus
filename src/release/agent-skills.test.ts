import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '../../test/support.js';

// CORE-1244: a stale local copy of the old pharn-ci installer in .agents/skills/ could not see the
// pharn-dev/pharn-guard step in ci.yml and could add a second one. The skills in .agents/skills/ are
// the ones skills-lock.json pins and no others. The workflows hold one Pharn Guard step, whichever of
// the tool's three names it uses.
//
// CORE-1923: this repository's own five skills live once, in plugins/pharn-node-diagnostics/skills/,
// where the Skills CLI and the plugin marketplaces install them from. .claude/skills/ links them.

/** A `uses:` line naming the Action as pharn-guard, or as pharn-gate or pharn-ci from before the renames. */
const PHARN_GUARD_USES = /^\s*(?:-\s*)?uses:\s*['"]?pharn-dev\/pharn-(?:guard|gate|ci)@/;

/** The entries of a repository folder, sorted, hidden ones (such as .DS_Store) left out. */
function entries(dir: string): string[] {
  return readdirSync(join(repoRoot, dir))
    .filter((name) => !name.startsWith('.'))
    .sort();
}

/** Where a link in .claude/skills/ points, `/`-separated: Windows reads a link back with `\\`. */
function linkTarget(name: string): string {
  return readlinkSync(join(repoRoot, '.claude/skills', name))
    .split(sep)
    .join('/');
}

const lock = JSON.parse(readFileSync(join(repoRoot, 'skills-lock.json'), 'utf8')) as {
  skills: Record<string, unknown>;
};
const pinned = Object.keys(lock.skills).sort();
const PLUGIN_SKILLS = 'plugins/pharn-node-diagnostics/skills';
/** Skills this repository is the source of, as agent-skills/catalog.json lists them. */
const catalog = JSON.parse(readFileSync(join(repoRoot, 'agent-skills/catalog.json'), 'utf8')) as {
  skills: { name: string }[];
};
const own = catalog.skills.map(({ name }) => name).sort();

describe('agent skills and the Pharn Guard step (CORE-1244, CORE-1923)', () => {
  it('.agents/skills/ holds the pinned skills only, and .claude/skills/ links those and our own', () => {
    expect(own).toEqual(
      ['diagnose', 'memory', 'rules', 'setup', 'verify'].map(
        (name) => `pharn-node-diagnostics-${name}`,
      ),
    );
    expect(entries('.agents/skills'), 'not in skills-lock.json: delete these local copies').toEqual(
      pinned,
    );
    expect(entries(PLUGIN_SKILLS)).toEqual(own);
    expect(entries('.claude/skills')).toEqual([...pinned, ...own].sort());
    for (const name of pinned) {
      expect(linkTarget(name)).toBe(`../../.agents/skills/${name}`);
    }
    for (const name of own) {
      expect(linkTarget(name)).toBe(`../../${PLUGIN_SKILLS}/${name}`);
    }
  });

  it('each skill is tracked once: no SKILL.md of one name in two folders', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
      .split('\0')
      .filter((path) => path.endsWith('/SKILL.md'));
    const names = tracked.map((path) => path.split('/').at(-2));
    expect(tracked.length).toBeGreaterThanOrEqual(own.length);
    expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
    expect(tracked.filter((path) => path.startsWith(`${PLUGIN_SKILLS}/`)).sort()).toEqual(
      own.map((name) => `${PLUGIN_SKILLS}/${name}/SKILL.md`),
    );
  });

  it('docs/agent-skills.md lists the five skills and installs them from this repository', () => {
    const section = readFileSync(join(repoRoot, 'docs/agent-skills.md'), 'utf8');
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toContain('./docs/agent-skills.md');
    const listed = [...section.matchAll(/^\| `([^`]+)`\s*\|/gm)].map((match) => match[1]).sort();
    expect(listed).toEqual(own);
    expect(section).toContain(
      "npx skills add pharn-dev/pharn-node-diagnostics --skill 'pharn-node-diagnostics-*'",
    );
    expect(section).toContain(
      'claude plugin install pharn-node-diagnostics --marketplace pharn-dev/pharn-node-diagnostics',
    );
  });

  it('the workflows run one Pharn Guard step, as pharn-dev/pharn-guard in ci.yml', () => {
    const steps = entries('.github/workflows')
      .filter((name) => /\.ya?ml$/.test(name))
      .flatMap((name) =>
        readFileSync(join(repoRoot, '.github/workflows', name), 'utf8')
          .split('\n')
          .flatMap((line, index) =>
            PHARN_GUARD_USES.test(line) ? [`${name}:${index + 1}: ${line.trim()}`] : [],
          ),
      );
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatch(/^ci\.yml:\d+: (?:- )?uses: pharn-dev\/pharn-guard@/);
  });
});
