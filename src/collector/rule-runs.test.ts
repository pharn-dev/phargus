import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, makeSample, tempDir, waitFor } from '../../test/support.js';
import {
  createCollector,
  type AggregatedWindow,
  type Alert,
  type AlertSink,
  type CollectorOptions,
  type RuleAlert,
  type WindowRule,
  type WindowRuleResult,
} from './index.js';
import {
  checkWindowRules,
  createRuleRuns,
  MAX_ALERT_FINDINGS,
  MAX_FINDING_LENGTH,
  MAX_RULE_FAILURES,
  MAX_RULE_WINDOWS,
  type RuleRuns,
} from './rule-runs.js';

// CORE-1324: how the collector schedules rules and turns their findings into alerts. The rules here
// are plain functions; the sandboxed ones are in src/cli/serve-rules.integration.test.ts.

afterAll(cleanup, 60_000);
afterEach(() => {
  vi.restoreAllMocks();
});

const TIMEOUT_MS = 5_000;

/** A closed window; rules here read only its `start`. */
function windowAt(start: number): AggregatedWindow {
  return { start, end: start + 1000 } as AggregatedWindow;
}

const found = (...starts: number[]): WindowRuleResult => ({
  ok: true,
  findings: starts.map((windowStart) => ({ windowStart, message: `at ${String(windowStart)}` })),
});
const FAILURE: WindowRuleResult = {
  ok: false,
  error: {
    code: 'PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT',
    message: 'the rule exceeded the 1000 ms timeout',
  },
};

/** A rule that gives `results` in turn (then no findings) and records the windows of each run. */
function scripted(id: string, results: readonly unknown[]): WindowRule & { seen: number[][] } {
  const seen: number[][] = [];
  return {
    id,
    seen,
    run(windows) {
      seen.push(windows.map((window) => window.start));
      const result = results[seen.length - 1];
      return result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve((result ?? found()) as WindowRuleResult);
    },
  };
}

/** A rule whose runs stay pending until `release()`. */
function held(id: string): WindowRule & { seen: number[][]; release(result?: unknown): void } {
  const seen: number[][] = [];
  const waiting: Array<(result: WindowRuleResult) => void> = [];
  return {
    id,
    seen,
    run(windows) {
      seen.push(windows.map((window) => window.start));
      return new Promise((resolve) => waiting.push(resolve));
    },
    release(result = found()) {
      waiting.shift()?.(result as WindowRuleResult);
    },
  };
}

type Harness = { runs: RuleRuns; alerts: RuleAlert[]; errors: Array<[string, string]> };

function harness(rules: readonly WindowRule[], historySize = MAX_RULE_WINDOWS): Harness {
  const alerts: RuleAlert[] = [];
  const errors: Array<[string, string]> = [];
  const runs = createRuleRuns({
    rules,
    historySize,
    raise: (alert) => alerts.push(alert),
    onError: (error, ruleId) => errors.push([ruleId, error.message]),
  });
  return { runs, alerts, errors };
}

/** Closes the windows one by one, each after the run for the one before it is over. */
async function feed(runs: RuleRuns, starts: readonly number[]): Promise<void> {
  for (const start of starts) {
    runs.window(windowAt(start));
    await runs.idle();
  }
}

describe('rule runs: alerts', () => {
  it('fires once when findings start, stays quiet while they go on, resolves, and can fire again', async () => {
    const rule = scripted('lag', [found(), found(2, 3), found(2, 3, 4), found(2, 3, 4), found(6)]);
    const { runs, alerts } = harness([rule]);
    await feed(runs, [1, 3, 4, 5, 6]);
    expect(alerts).toEqual([
      {
        kind: 'rule',
        state: 'firing',
        ruleId: 'lag',
        count: 2,
        findings: [
          { windowStart: 2, message: 'at 2' },
          { windowStart: 3, message: 'at 3' },
        ],
        windowStart: 3,
        windowEnd: 1003,
      },
      {
        kind: 'rule',
        state: 'resolved',
        ruleId: 'lag',
        count: 0,
        findings: [],
        windowStart: 5,
        windowEnd: 1005,
      },
      {
        kind: 'rule',
        state: 'firing',
        ruleId: 'lag',
        count: 1,
        findings: [{ windowStart: 6, message: 'at 6' }],
        windowStart: 6,
        windowEnd: 1006,
      },
    ]);
  });

  it('caps the findings of one alert and the length of a message, and counts all of them', async () => {
    const findings = Array.from({ length: 12 }, (_, i) => ({
      windowStart: i,
      message: String(i).padEnd(MAX_FINDING_LENGTH + 100, 'x'),
    }));
    const { runs, alerts } = harness([scripted('many', [{ ok: true, findings }])]);
    await feed(runs, [1]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.count).toBe(12);
    expect(alerts[0]?.findings).toHaveLength(MAX_ALERT_FINDINGS);
    expect(alerts[0]?.findings.at(-1)?.windowStart).toBe(11);
    expect(alerts[0]?.findings.map(({ message }) => message.length)).toEqual(
      Array.from({ length: MAX_ALERT_FINDINGS }, () => MAX_FINDING_LENGTH),
    );
  });

  it('does not cut a message in the middle of a surrogate pair', async () => {
    const kept = 'x'.repeat(MAX_FINDING_LENGTH - 1);
    const findings = [{ windowStart: 1, message: `${kept}😀` }];
    const { runs, alerts } = harness([scripted('emoji', [{ ok: true, findings }])]);
    await feed(runs, [1]);
    expect(alerts[0]?.findings).toEqual([{ windowStart: 1, message: kept }]);
  });
});

describe('rule runs: schedule', () => {
  it('keeps one run in flight, and the next one gets every window closed meanwhile', async () => {
    const rule = held('slow');
    const { runs } = harness([rule]);
    for (const start of [1, 2, 3]) runs.window(windowAt(start));
    expect(rule.seen).toEqual([[1]]);
    rule.release();
    await waitFor(() => rule.seen.length === 2, TIMEOUT_MS, 'the second run');
    expect(rule.seen[1]).toEqual([1, 2, 3]);
    rule.release();
    await runs.idle();
    expect(rule.seen).toHaveLength(2);
    expect(runs.counters).toEqual({ failed: 0, skippedWindows: 0 });
  });

  it('shows a rule at most `historySize` windows and counts the ones no run saw', async () => {
    const rule = held('slow');
    const { runs } = harness([rule]);
    const total = 1 + MAX_RULE_WINDOWS + 5;
    for (let start = 1; start <= total; start += 1) runs.window(windowAt(start));
    rule.release();
    await waitFor(() => rule.seen.length === 2, TIMEOUT_MS, 'the second run');
    rule.release();
    await runs.idle();
    expect(rule.seen[1]).toHaveLength(MAX_RULE_WINDOWS);
    expect(rule.seen[1]?.at(-1)).toBe(total);
    expect(runs.counters.skippedWindows).toBe(5);
  });

  it('close() waits for the rule in flight, raises its alert, and starts no other rule or run', async () => {
    const first = held('first');
    const second = held('second');
    const { runs, alerts } = harness([first, second]);
    runs.window(windowAt(1));
    runs.window(windowAt(2));
    let closed = false;
    const closing = runs.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);

    first.release(found(1));
    await closing;
    runs.window(windowAt(3));
    await runs.idle();
    expect(alerts.map(({ ruleId, state }) => [ruleId, state])).toEqual([['first', 'firing']]);
    expect(first.seen).toHaveLength(1);
    expect(second.seen).toEqual([]);
    // Window 2 closed during the run and no run came after it.
    expect(runs.counters.skippedWindows).toBe(1);
  });
});

describe('rule runs: failures', () => {
  it('reports the first failure, turns the rule off after 3 in a row, and runs the others on', async () => {
    const bad = scripted('bad', Array<WindowRuleResult>(9).fill(FAILURE));
    const good = scripted('good', []);
    const { runs, errors } = harness([bad, good]);
    await feed(runs, [1, 2, 3, 4, 5]);
    expect(errors).toEqual([
      [
        'bad',
        'rule "bad" failed: PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT: the rule exceeded the 1000 ms timeout',
      ],
      [
        'bad',
        'rule "bad" is off after 3 failures in a row; restart to run it again: ' +
          'PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT: the rule exceeded the 1000 ms timeout',
      ],
    ]);
    expect(bad.seen).toHaveLength(MAX_RULE_FAILURES);
    expect(good.seen).toHaveLength(5);
    expect(runs.counters.failed).toBe(MAX_RULE_FAILURES);
  });

  it('a success resets the streak, and a failure does not change the alert state', async () => {
    const rule = scripted('flaky', [found(1), FAILURE, FAILURE, found(1, 4), FAILURE, FAILURE]);
    const { runs, alerts, errors } = harness([rule]);
    await feed(runs, [1, 2, 3, 4, 5, 6, 7]);
    expect(rule.seen).toHaveLength(7);
    expect(errors).toHaveLength(1);
    expect(runs.counters.failed).toBe(4);
    expect(alerts.map(({ state, windowStart }) => [state, windowStart])).toEqual([
      ['firing', 1],
      ['resolved', 7],
    ]);
  });

  it('a rule turned off while firing stays firing, and later windows are not counted as skipped', async () => {
    const rule = scripted('r', [found(1), FAILURE, FAILURE, FAILURE]);
    const { runs, alerts } = harness([rule]);
    await feed(runs, [1, 2, 3, 4, 5, 6]);
    await runs.close();
    expect(rule.seen).toHaveLength(4);
    expect(alerts.map(({ state }) => state)).toEqual(['firing']);
    expect(runs.counters).toEqual({ failed: 3, skippedWindows: 0 });
  });

  it('counts the windows that close while the last rule fails for the third time', async () => {
    const rule = held('r');
    const { runs } = harness([rule]);
    for (const start of [1, 2, 3]) {
      runs.window(windowAt(start));
      if (start === MAX_RULE_FAILURES) {
        runs.window(windowAt(4));
        runs.window(windowAt(5));
      }
      rule.release(FAILURE);
      await runs.idle();
    }
    expect(runs.counters).toEqual({ failed: MAX_RULE_FAILURES, skippedWindows: 2 });
    // The rule is off: a later window is not counted, and close() does not count twice.
    runs.window(windowAt(6));
    await runs.close();
    expect(rule.seen).toEqual([[1], [1, 2], [1, 2, 3]]);
    expect(runs.counters.skippedWindows).toBe(2);
  });

  it('counts a rejection that has no string form as a failed run', async () => {
    const rule: WindowRule = {
      id: 'odd',
      run: () => Promise.reject(Object.create(null)),
    };
    const { runs, errors } = harness([rule]);
    await feed(runs, [1]);
    await runs.close();
    expect(runs.counters.failed).toBe(1);
    expect(errors[0]?.[1]).toContain('rule "odd" failed: ');
  });

  it.each([
    ['a rejection', new Error('boom'), 'boom'],
    ['no result', null, 'Cannot read properties of null'],
    ['findings that are not an array', { ok: true, findings: 5 }, 'findings is not an array'],
    // A hole, which `map` would skip.
    ['a missing finding', { ok: true, findings: new Array(1) }, 'undefined'],
    [
      'a result without `ok: true`',
      { findings: [] },
      'the result has neither ok: true nor an error',
    ],
    ['a truthy `ok`', { ok: 'yes', findings: [] }, 'the result has neither ok: true nor an error'],
    ['a failure without an error', { ok: false }, 'the result has neither ok: true nor an error'],
    ['a finding without a message', { ok: true, findings: [{ windowStart: 1 }] }, 'a finding is'],
    ['a fractional window', { ok: true, findings: [{ windowStart: 1.5, message: '' }] }, 'a find'],
  ])('counts %s as a failed run', async (_what, result, message) => {
    // `null` is a result here, not "none scripted".
    const rule: WindowRule = {
      id: 'odd',
      run: () =>
        result instanceof Error
          ? Promise.reject(result)
          : Promise.resolve(result as unknown as WindowRuleResult),
    };
    const { runs, alerts, errors } = harness([rule]);
    await feed(runs, [1]);
    expect(runs.counters.failed).toBe(1);
    expect(errors[0]?.[1]).toContain('rule "odd" failed: ');
    expect(errors[0]?.[1]).toContain(message);
    expect(alerts).toEqual([]);
  });

  it('warns through the process without a handler, or when the handler throws', async () => {
    const warnings = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const text = (): string[] => warnings.mock.calls.map(([warning]) => String(warning));
    const silent = createRuleRuns({
      rules: [scripted('a', [FAILURE])],
      historySize: 10,
      raise: () => undefined,
    });
    await feed(silent, [1]);
    expect(text()).toEqual([expect.stringContaining('rule "a" failed')]);

    warnings.mockClear();
    const throwing = createRuleRuns({
      rules: [scripted('b', [FAILURE])],
      historySize: 10,
      raise: () => undefined,
      onError: () => {
        throw new Error('handler broke');
      },
    });
    await feed(throwing, [1]);
    expect(text()).toEqual([
      expect.stringContaining('handler broke'),
      expect.stringContaining('rule "b" failed'),
    ]);
  });
});

describe('checkWindowRules', () => {
  const run = (): Promise<WindowRuleResult> => Promise.resolve(found());
  it.each([
    ['not an array', {}, 'rules must be an array'],
    ['a rule that is not an object', [null], 'rules[0]: id must be a non-empty string'],
    [
      'a hole in the array',
      Object.assign(new Array(2), { 1: { id: 'a', run } }),
      'rules[0]: id must be a non-empty string',
    ],
    ['an empty id', [{ id: '', run }], 'rules[0]: id must be a non-empty string'],
    ['no run function', [{ id: 'a' }], 'rule "a": run must be a function'],
    [
      'a repeated id',
      [
        { id: 'a', run },
        { id: 'a', run },
      ],
      'rule "a" is given more than once',
    ],
  ])('refuses %s', (_what, rules, message) => {
    expect(() => checkWindowRules(rules)).toThrow(new TypeError(message));
    expect(() =>
      createCollector({ windowMs: 1000, capacity: 10, rules: rules as readonly WindowRule[] }),
    ).toThrow(new TypeError(message));
  });
});

/** A sink that records what it got and whether it was closed by then. */
function recordingSink(): AlertSink & { got: Alert[]; closed: () => boolean } {
  const got: Alert[] = [];
  let closed = false;
  return {
    type: 'test',
    name: undefined,
    failed: 0,
    dropped: 0,
    got,
    closed: () => closed,
    send(alert) {
      if (closed) throw new Error('sent after close');
      got.push(alert);
      return Promise.resolve();
    },
    close() {
      closed = true;
      return Promise.resolve();
    },
  };
}

const collectorWith = (options: Partial<CollectorOptions>) =>
  createCollector({ windowMs: 1000, capacity: 10, ...options });

describe('collector rules', () => {
  it('has no rule counters without rules', () => {
    expect(collectorWith({}).rules).toBeUndefined();
    expect(collectorWith({ rules: [] }).rules).toEqual({ failed: 0, skippedWindows: 0 });
  });

  it('refuses an onRuleError that is not a function', () => {
    const onRuleError = 'log' as unknown as () => void;
    expect(() => collectorWith({ rules: [], onRuleError })).toThrow(
      new TypeError('onRuleError must be a function'),
    );
  });

  it.each([
    [2, 2],
    [400, MAX_RULE_WINDOWS],
  ])('with capacity %i shows a rule at most %i windows', async (capacity, most) => {
    const rule = scripted('all', []);
    const collector = collectorWith({ capacity, rules: [rule] });
    const samples = Array.from({ length: most + 2 }, (_, i) => makeSample(1100 + i * 1000));
    await collector.consume(Readable.from(samples));
    await collector.close();
    expect(rule.seen.at(-1)).toHaveLength(most);
  });

  it('consume() waits for the last run, and its alert reaches the ring, a listener and a sink', async () => {
    const sink = recordingSink();
    const rule: WindowRule = {
      id: 'late',
      run: async (windows) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return windows.length === 3 ? found(2000) : found();
      },
    };
    const collector = collectorWith({ rules: [rule], sinks: [sink] });
    const heard: Alert[] = [];
    collector.subscribe({ alert: (alert) => heard.push(alert) });
    await collector.consume(Readable.from([1100, 2100, 3100].map((at) => makeSample(at))));
    const alert = { kind: 'rule', state: 'firing', ruleId: 'late', count: 1, windowStart: 3000 };
    expect(collector.alerts.snapshot()).toEqual([expect.objectContaining(alert)]);
    expect(heard).toEqual(collector.alerts.snapshot());
    expect(sink.got).toEqual(heard);
    await collector.close();
  });

  it('keeps closing windows while a rule is pending, and close() sends its alert before the sink closes', async () => {
    const sink = recordingSink();
    const rule = held('slow');
    const collector = collectorWith({ rules: [rule], sinks: [sink] });
    const source = new PassThrough({ objectMode: true });
    const consumed = collector.consume(source);
    for (const at of [1100, 2100, 3100, 4100]) source.write(makeSample(at));
    await waitFor(() => collector.windows.size() === 3, TIMEOUT_MS, 'three windows');
    expect(rule.seen).toEqual([[1000]]);

    const closing = collector.close();
    rule.release(found(1000));
    await closing;
    expect(sink.got.map((alert) => alert.state)).toEqual(['firing']);
    expect(sink.closed()).toBe(true);
    source.end();
    await consumed;
    expect(rule.seen).toHaveLength(1);
  });

  it('does not show a rule the windows restored from disk', async () => {
    const path = join(tempDir('pharn-node-diagnostics-rules-restore-'), 'windows.ndjson');
    const persist = { path, maxBytes: 1_000_000 };
    writeFileSync(path, '');
    const first = collectorWith({ persist });
    await first.consume(Readable.from([makeSample(1100)]));
    await first.close();

    const rule = scripted('fresh', []);
    const second = collectorWith({ persist, rules: [rule] });
    await second.consume(Readable.from([makeSample(5100)]));
    await second.close();
    expect(second.persistence?.restored).toBe(1);
    expect(rule.seen).toEqual([[5000]]);
  });
});
