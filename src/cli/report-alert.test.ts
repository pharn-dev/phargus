import { describe, expect, it } from 'vitest';
import { formatAlert } from './report.js';

describe('formatAlert', () => {
  it('prints a threshold alert unchanged', () => {
    expect(
      formatAlert({
        ruleId: 'eventLoop.p99>50ms',
        metric: 'eventLoop.p99',
        comparison: '>',
        threshold: 50_000_000,
        observed: 61_000_000,
        windowStart: 1_700_000_001_000,
        windowEnd: 1_700_000_002_000,
        state: 'firing',
      }),
    ).toBe(
      'alert firing "eventLoop.p99>50ms": eventLoop.p99 is 61000000 in the window starting 1700000001000',
    );
  });

  it('prints a new-since-commit alert with its signature and both commits (CORE-528)', () => {
    expect(
      formatAlert({
        kind: 'new-since-commit',
        state: 'firing',
        signature: 'v1:abc',
        class: 'TypeError',
        commit: 'fa1eade',
        previousCommit: '0c2b9e4',
        requests: 100,
        memory: 'since-start',
        windowStart: 1_700_000_001_000,
        windowEnd: 1_700_000_002_000,
      }),
    ).toBe(
      'alert firing new-since-commit: TypeError v1:abc first seen on commit fa1eade (not on 0c2b9e4)',
    );
  });
});
