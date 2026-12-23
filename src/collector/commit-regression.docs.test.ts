import { readdirSync, readFileSync } from 'node:fs';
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

const features = section(
  readFileSync(join(repoRoot, 'FEATURES.md'), 'utf8'),
  '## 4. Data pipeline & export',
);
const limits = section(
  readFileSync(join(repoRoot, 'docs', 'LIMITS.md'), 'utf8'),
  '## 10. A regression tied to a commit',
);
const api = section(
  readFileSync(join(repoRoot, 'docs', 'API.md'), 'utf8'),
  '## `@pharn-dev/phargus/collector`',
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

  it('CORE-1308: each doc says `phargus serve` keeps the previous commit only with --persist', () => {
    for (const doc of [features, limits, api]) {
      expect(unwrapped(doc)).toMatch(
        /`phargus serve` [^.]*(needs|only when|only with) `--persist( <file>)?` \(or `PHARGUS_PERSIST`\)[^.]* restart/,
      );
    }
  });

  it('CORE-1308: no current doc says `phargus serve` keeps no window file', () => {
    // CHANGELOG.md, docs/reviews and docs/decisions are records: they may quote an old claim.
    const wrong = ['.', 'docs'].flatMap((dir) =>
      readdirSync(join(repoRoot, dir))
        .filter((name) => name.endsWith('.md') && name !== 'CHANGELOG.md')
        .map((name) => join(dir, name))
        .filter((path) =>
          unwrapped(readFileSync(join(repoRoot, path), 'utf8')).includes('keeps no window file'),
        ),
    );
    expect(wrong).toEqual([]);
  });
});
