import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '../../test/support.js';
import {
  MIN_EVENT_LOOP_P99_RISE_NS,
  MIN_HEAP_AFTER_GC_RISE_BYTES,
  MIN_REGRESSION_PERCENT,
  MIN_REGRESSION_WINDOWS,
  MIN_ROUTE_DURATION_RISE_NS,
} from './commit-regression.js';
import { MAX_ROUTE_DURATIONS, MAX_WINDOW_ROUTES } from './window-routes.js';

// CORE-529: docs/LIMITS.md states what a commit regression can and cannot tell you, and both docs
// carry the thresholds the code uses.

function section(doc: string, heading: string): string {
  const start = doc.indexOf(heading);
  const end = doc.indexOf('\n## ', start + 1);
  return start === -1 ? '' : doc.slice(start, end === -1 ? undefined : end);
}

/** Markdown on one line, so that a phrase matches wherever the text wraps. */
function unwrapped(text: string): string {
  return text.replace(/\s+/g, ' ');
}

/**
 * The sentences that say `pharn-node-diagnostics serve` keeps no window file without naming the switch that keeps
 * one. A sentence ends at a full stop and a space, an empty line, a list item or a table row.
 */
function deniesWindowFile(markdown: string): string[] {
  return markdown
    .split(/\.\s|\n\s*(?:\n|[-|] )/)
    .map((sentence) => unwrapped(sentence))
    .filter(
      (sentence) =>
        sentence.includes('pharn-node-diagnostics serve') &&
        /(?:no|not|n't|never)\b[^,;:]{0,40}\bwindow(?:s| file)/i.test(sentence) &&
        !/--persist|PHARN_NODE_DIAGNOSTICS_PERSIST/.test(sentence),
    );
}

const features = section(
  readFileSync(join(repoRoot, 'FEATURES.md'), 'utf8'),
  '## 4. Data pipeline & export',
);
const limits = section(
  readFileSync(join(repoRoot, 'docs', 'LIMITS.md'), 'utf8'),
  '## 9. A regression tied to a commit',
);
const api = section(
  readFileSync(join(repoRoot, 'docs', 'API.md'), 'utf8'),
  '## `pharn-node-diagnostics/collector`',
);

describe('docs — a regression tied to a commit', () => {
  it('LIMITS.md says a regression names a commit and not a line, and what can look like one', () => {
    expect(limits).toContain('A regression names a commit, not a line.');
    expect(limits).toContain('Advisory, never proof.');
    for (const cause of ['traffic mix', 'cold caches', 'noisy neighbour']) {
      expect(limits).toContain(cause);
    }
  });

  it('LIMITS.md and API.md carry the thresholds the code uses', () => {
    expect([MIN_REGRESSION_WINDOWS, MIN_REGRESSION_PERCENT]).toEqual([20, 25]);
    expect(MIN_EVENT_LOOP_P99_RISE_NS).toBe(5 * 1_000_000);
    expect(MIN_HEAP_AFTER_GC_RISE_BYTES).toBe(16 * 1_048_576);
    for (const doc of [limits, api]) {
      expect(doc).toContain('20 windows');
      expect(doc).toContain('25 %');
      expect(doc).toContain('5 ms');
      expect(doc).toContain('16 MiB');
      expect(doc).toContain('`not-enough-data`');
    }
  });

  it('LIMITS.md carries the route floor and caps the code uses', () => {
    expect(MIN_ROUTE_DURATION_RISE_NS).toBe(5 * 1_000_000);
    const routes = limits.slice(limits.indexOf('**Request time per route'));
    expect(routes).toContain('at least 5 ms');
    expect(routes).toContain(`${String(MAX_WINDOW_ROUTES)} templates`);
    expect(routes).toContain(`${String(MAX_ROUTE_DURATIONS)} durations`);
  });

  it('CORE-1308: each doc says `pharn-node-diagnostics serve` keeps the previous commit only with --persist', () => {
    // Whole sentences: a word added inside one ("no longer needs") fails.
    expect(unwrapped(features)).toContain(
      "`pharn-node-diagnostics serve` needs `--persist` (or `PHARN_NODE_DIAGNOSTICS_PERSIST`) to still have the previous commit's windows after a restart.",
    );
    expect(unwrapped(limits)).toContain(
      "`pharn-node-diagnostics serve` reads one process, so it has a previous commit only when `--persist <file>` (or `PHARN_NODE_DIAGNOSTICS_PERSIST`) kept that commit's windows across the restart.",
    );
    expect(unwrapped(api)).toContain(
      '`pharn-node-diagnostics serve` reads one process, so it has a previous commit to compare with only with `--persist <file>` (or `PHARN_NODE_DIAGNOSTICS_PERSIST`), which keeps the windows across a restart.',
    );
  });

  it('CORE-1308: the check below finds the false claim in other words, and passes a true one', () => {
    const wrong = [
      '`pharn-node-diagnostics serve` reads one process and keeps no window\n  file, so it compares nothing yet.',
      '`pharn-node-diagnostics serve` does not keep a window file.',
      "`pharn-node-diagnostics serve` doesn't keep the previous commit's windows.",
      'No window file is kept by `pharn-node-diagnostics serve`.',
      '`pharn-node-diagnostics serve app.ndjson` never keeps the windows.',
      '- `pharn-node-diagnostics serve` has no window file\n- `--persist` is an option of your own collector',
      '| `pharn-node-diagnostics serve` | Never keeps the windows |',
      '| `pharn-node-diagnostics serve` | Keeps no window file |\n| `--persist` | An option of your own collector |',
    ];
    const right = [
      '`pharn-node-diagnostics serve` keeps no window file without `--persist`.',
      'Unless `PHARN_NODE_DIAGNOSTICS_PERSIST` is set, `pharn-node-diagnostics serve` does not keep\n  the windows across a restart.',
      '`pharn-node-diagnostics serve` reads one process. The agent writes no window file.',
      '## `pharn-node-diagnostics serve`\n\nThe agent writes no window file.',
      '`pharn-node-diagnostics serve` does not open its port before the collector has restored the windows.',
    ];
    expect(wrong.filter((text) => deniesWindowFile(text).length === 0)).toEqual([]);
    expect(right.flatMap((text) => deniesWindowFile(text))).toEqual([]);
  });

  it('CORE-1308: no current doc says `pharn-node-diagnostics serve` keeps no window file', () => {
    // Tracked files only, so a local draft is not read. Left out: records, which may quote an old
    // claim, and the agent skills skills-lock.json pins, which only their own repository can correct.
    // This repository's own skills (plugins/, agent-skills/) are read.
    const docs = execFileSync(
      'git',
      ['ls-files', '*.md', ':!CHANGELOG.md', ':!docs/reviews', ':!docs/decisions', ':!.agents'],
      { cwd: repoRoot, encoding: 'utf8' },
    )
      .trim()
      .split('\n');
    expect(docs).toEqual(
      expect.arrayContaining([
        'docs/LIMITS.md',
        'bench/README.md',
        'examples/express-app/README.md',
      ]),
    );
    const wrong = docs.flatMap((path) =>
      deniesWindowFile(readFileSync(join(repoRoot, path), 'utf8')).map(
        (text) => `${path}: ${text}`,
      ),
    );
    expect(wrong).toEqual([]);
  });
});
