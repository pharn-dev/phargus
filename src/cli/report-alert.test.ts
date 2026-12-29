import { describe, expect, it } from 'vitest';
import type { RuleAlert } from '../collector/index.js';
import { formatAlert, formatCounts, oneLine } from './report.js';

function ruleAlert(overrides: Partial<RuleAlert> = {}): RuleAlert {
  return {
    kind: 'rule',
    state: 'firing',
    ruleId: 'slow',
    count: 3,
    findings: [
      { windowStart: 1000, message: 'first' },
      { windowStart: 2000, message: 'last' },
    ],
    windowStart: 9000,
    windowEnd: 10_000,
    ...overrides,
  };
}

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

  it('prints a rule alert with its last finding, the window it names and how many more there are (CORE-1324)', () => {
    expect(formatAlert(ruleAlert())).toBe(
      'alert firing rule "slow": last in the window starting 2000 (+2 more findings)',
    );
    expect(formatAlert(ruleAlert({ count: 2 }))).toBe(
      'alert firing rule "slow": last in the window starting 2000 (+1 more finding)',
    );
    expect(
      formatAlert(ruleAlert({ count: 1, findings: [{ windowStart: 1000, message: 'only' }] })),
    ).toBe('alert firing rule "slow": only in the window starting 1000');
    expect(formatAlert(ruleAlert({ state: 'resolved', count: 0, findings: [] }))).toBe(
      'alert resolved rule "slow": no new findings',
    );
  });

  it('keeps a rule alert on one line, without control characters from the rule', () => {
    const line = formatAlert(
      ruleAlert({
        ruleId: 'a\nb',
        count: 1,
        findings: [
          { windowStart: 1000, message: 'x\r\npharn-node-diagnostics: fake\u001b[31m\u2028y' },
        ],
      }),
    );
    expect(line).toBe(
      'alert firing rule "a b": x pharn-node-diagnostics: fake [31m y in the window starting 1000',
    );
    expect(oneLine('z'.repeat(5000))).toHaveLength(1000);
  });

  it('removes bidi controls, keeps joined emoji and never cuts one character in half', () => {
    expect(oneLine('a\u202Eb')).toBe('a b');
    const family = '👩\u200D👧';
    expect(oneLine(family)).toBe(family);
    expect(oneLine(`${'z'.repeat(999)}😀`)).toBe('z'.repeat(999));
  });
});

describe('formatCounts', () => {
  const counts = {
    invalid: 0,
    oversized: 0,
    foreign: 0,
    ignored: 0,
    droppedEvents: 0,
    passthroughDropped: 0,
    droppedSamples: 0,
    droppedSpans: 0,
  };

  it('has the rule counters only with --rules', () => {
    expect(formatCounts(counts)).not.toContain('rule');
    expect(formatCounts({ ...counts, ruleFailed: 3, ruleSkippedWindows: 7 })).toMatch(
      / collector\.ruleFailed=3 collector\.ruleSkippedWindows=7$/,
    );
  });

  it('has the error message counters only with that path on, after pharn.dropped', () => {
    expect(formatCounts({ ...counts, pharnDropped: 1 })).toMatch(/ pharn\.dropped=1$/);
    expect(
      formatCounts({
        ...counts,
        pharnDropped: 1,
        messagesSent: 4,
        messagesDropped: 0,
        otlpSent: 3,
      }),
    ).toMatch(/ pharn\.dropped=1 pharn\.messagesSent=4 pharn\.messagesDropped=0 otlp\.sent=3$/);
  });

  it('has the OTLP counters only with OTLP on, after every other', () => {
    expect(formatCounts({ ...counts, pharnDropped: 1 })).not.toContain('otlp');
    expect(formatCounts({ ...counts, pharnDropped: 1, otlpSent: 3, otlpDropped: 2 })).toMatch(
      / pharn\.dropped=1 otlp\.sent=3 otlp\.dropped=2$/,
    );
  });
});
