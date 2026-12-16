import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '../../test/support.js';

// CORE-1244: a stale local copy of the old pharn-ci installer in .agents/skills/ could not see the
// pharn-dev/pharn-guard step in ci.yml and could add a second one. The skills in .agents/skills/ are
// the ones skills-lock.json pins and .claude/skills/ links, and the workflows hold one Pharn Guard
// step, whichever of the tool's three names it uses.

/** A `uses:` line naming the Action as pharn-guard, or as pharn-gate or pharn-ci from before the renames. */
const PHARN_GUARD_USES = /^\s*(?:-\s*)?uses:\s*['"]?pharn-dev\/pharn-(?:guard|gate|ci)@/;

/** The entries of a repository folder, sorted, hidden ones (such as .DS_Store) left out. */
function entries(dir: string): string[] {
  return readdirSync(join(repoRoot, dir))
    .filter((name) => !name.startsWith('.'))
    .sort();
}

const lock = JSON.parse(readFileSync(join(repoRoot, 'skills-lock.json'), 'utf8')) as {
  skills: Record<string, unknown>;
};
const pinned = Object.keys(lock.skills).sort();

describe('agent skills and the Pharn Guard step (CORE-1244)', () => {
  it('.agents/skills/ holds the skills skills-lock.json pins, each linked from .claude/skills/', () => {
    const installed = entries('.agents/skills');
    const notPinned = installed.filter((name) => !pinned.includes(name));
    expect(notPinned, 'not in skills-lock.json: delete these local copies').toEqual([]);
    expect(installed).toEqual(pinned);
    expect(entries('.claude/skills')).toEqual(pinned);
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
