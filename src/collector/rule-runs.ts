import { toError } from './alert-sink.js';
import { createRingBuffer } from './ring-buffer.js';
import type { AggregatedWindow } from './window.js';

// CORE-1324: rules that look at the recent closed windows, run beside the pipeline. The collector
// takes each rule as a function (the CLI builds it from the plugin runner's sandbox), so nothing
// here imports a module that depends on the collector.

/** Most windows a rule sees, and so the longest a rule may fall behind before windows are skipped. */
export const MAX_RULE_WINDOWS = 300;
/** Failures in a row after which a rule is turned off. */
export const MAX_RULE_FAILURES = 3;
/** Most findings one alert lists; `count` says how many there were. */
export const MAX_ALERT_FINDINGS = 10;
/** Longest finding message an alert carries, in characters. */
export const MAX_FINDING_LENGTH = 512;

type Finding = { windowStart: number; message: string };

/** What one run of a rule gave; the plugin runner's `RuleRunResult` fits it. */
export type WindowRuleResult =
  | { ok: true; findings: readonly { windowStart: number; message: string }[] }
  | { ok: false; error: { code: string; message: string } };

/** A rule over the recent closed windows, oldest first. A rejection counts as a failed run. */
export type WindowRule = {
  readonly id: string;
  run(windows: readonly AggregatedWindow[]): Promise<WindowRuleResult>;
};

/**
 * One edge of a rule: `firing` when a run reports a window the rule's previous run did not,
 * `resolved` on the first run after it that reports no new one.
 */
export type RuleAlert = {
  kind: 'rule';
  state: 'firing' | 'resolved';
  ruleId: string;
  /** New findings in this run; 0 when resolved. */
  count: number;
  /** The last 10 new findings in the rule's order, messages cut to 512 characters. */
  findings: { windowStart: number; message: string }[];
  /** The newest window the run saw. */
  windowStart: number;
  windowEnd: number;
};

/** Integer, saturating counters over every rule. */
export type RuleRunCounters = {
  /** Runs that failed: the rule threw, timed out, or gave a malformed result. */
  readonly failed: number;
  /**
   * Windows no run ever saw, because the rules were too slow, the last one was turned off, or the
   * collector closed first. Windows that close once every rule is off are not counted.
   */
  readonly skippedWindows: number;
};

export type RuleRuns = {
  readonly counters: RuleRunCounters;
  /** Hands over one closed window. Never throws and never waits for a rule. */
  window(window: AggregatedWindow): void;
  /** Resolves once no run is due or in flight. Never rejects. */
  idle(): Promise<void>;
  /** Starts no further rule and waits for the one in flight. Never rejects. */
  close(): Promise<void>;
};

type RuleState = {
  readonly rule: WindowRule;
  /** The windows the last successful run reported, by `windowStart`. */
  previous: ReadonlySet<number>;
  firing: boolean;
  /** Failures since the last success. */
  streak: number;
  reported: boolean;
  off: boolean;
};

const add = (total: number, n: number): number => Math.min(Number.MAX_SAFE_INTEGER, total + n);

/** `rules` as given, checked: an array of `{ id, run }` with unique, non-empty ids. */
export function checkWindowRules(rules: unknown): readonly WindowRule[] {
  if (!Array.isArray(rules)) {
    throw new TypeError('rules must be an array');
  }
  const ids = new Set<string>();
  // Not `forEach`, which skips the holes of a sparse array.
  for (const [index, rule] of (rules as unknown[]).entries()) {
    const { id, run } = (rule ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || id.length === 0) {
      throw new TypeError(`rules[${String(index)}]: id must be a non-empty string`);
    }
    if (typeof run !== 'function') {
      throw new TypeError(`rule "${id}": run must be a function`);
    }
    if (ids.has(id)) {
      throw new TypeError(`rule "${id}" is given more than once`);
    }
    ids.add(id);
  }
  return rules as WindowRule[];
}

/** The findings of one result, copied and with their messages cut; throws for anything else. */
function readFindings(result: WindowRuleResult): Finding[] {
  // A rule is the caller's own function, so its result may not match the type.
  if (result.ok !== true) {
    const { error } = result as { error?: { code: string; message: string } | null };
    throw new Error(
      typeof error === 'object' && error !== null
        ? `${error.code}: ${error.message}`
        : 'the result has neither ok: true nor an error',
    );
  }
  if (!Array.isArray(result.findings)) {
    throw new TypeError('findings is not an array');
  }
  // Not `map`, which skips the holes of a sparse array.
  return Array.from(result.findings as readonly Finding[], ({ windowStart, message }) => {
    if (!Number.isSafeInteger(windowStart) || typeof message !== 'string') {
      throw new TypeError('a finding is not { windowStart: integer, message: string }');
    }
    return {
      windowStart,
      // The replace drops half of a surrogate pair the cut left behind.
      message: message.slice(0, MAX_FINDING_LENGTH).replace(/[\uD800-\uDBFF]$/, ''),
    };
  });
}

/**
 * Runs every rule over the recent windows each time one closes, one run at a time: windows that
 * close during a run go to the next one. `raise` must not throw.
 */
export function createRuleRuns(options: {
  rules: readonly WindowRule[];
  historySize: number;
  raise: (alert: RuleAlert) => void;
  onError?: ((error: Error, ruleId: string) => void) | undefined;
}): RuleRuns {
  const { raise, onError } = options;
  const history = createRingBuffer<AggregatedWindow>(options.historySize);
  const states = options.rules.map((rule): RuleState => ({
    rule,
    previous: new Set(),
    firing: false,
    streak: 0,
    reported: false,
    off: false,
  }));
  let failed = 0;
  let skippedWindows = 0;
  /** Windows closed since the last run took its snapshot. */
  let unseen = 0;
  let busy = false;
  let closed = false;
  let idle: Promise<void> = Promise.resolve();

  /** To `onError`; without one, or when it throws, a process warning, so no failure is silent. */
  function report(message: string, ruleId: string, cause: unknown): void {
    const error = new Error(message, { cause });
    if (onError !== undefined) {
      try {
        onError(error, ruleId);
        return;
      } catch (handlerError) {
        process.emitWarning(toError(handlerError));
      }
    }
    process.emitWarning(error);
  }

  function fail(state: RuleState, cause: unknown): void {
    const { id } = state.rule;
    const { message } = toError(cause);
    failed = add(failed, 1);
    state.streak += 1;
    // Once per rule: `failed` counts the rest.
    if (!state.reported) {
      state.reported = true;
      report(`rule "${id}" failed: ${message}`, id, cause);
    }
    if (state.streak === MAX_RULE_FAILURES) {
      state.off = true;
      const times = `${String(MAX_RULE_FAILURES)} failures in a row`;
      report(`rule "${id}" is off after ${times}; restart to run it again: ${message}`, id, cause);
    }
  }

  async function runOne(state: RuleState, windows: readonly AggregatedWindow[]): Promise<void> {
    let findings: Finding[];
    try {
      findings = readFindings(await state.rule.run(windows));
    } catch (error) {
      fail(state, error);
      return;
    }
    state.streak = 0;
    // Compared by window only: a rule's message may change as its run of windows grows.
    const { previous } = state;
    const fresh = findings.filter((finding) => !previous.has(finding.windowStart));
    state.previous = new Set(findings.map((finding) => finding.windowStart));
    const firing = fresh.length > 0;
    const newest = windows.at(-1);
    if (firing === state.firing || newest === undefined) return;
    state.firing = firing;
    raise({
      kind: 'rule',
      state: firing ? 'firing' : 'resolved',
      ruleId: state.rule.id,
      count: fresh.length,
      findings: fresh.slice(-MAX_ALERT_FINDINGS),
      windowStart: newest.start,
      windowEnd: newest.end,
    });
  }

  async function drain(): Promise<void> {
    while (unseen > 0 && !closed && states.some((state) => !state.off)) {
      const windows = history.snapshot();
      skippedWindows = add(skippedWindows, Math.max(0, unseen - windows.length));
      unseen = 0;
      for (const state of states) {
        // Checked before each rule: closing waits for the one in flight, not for all of them.
        if (closed) break;
        if (!state.off) await runOne(state, windows);
      }
    }
    // In the same step as the loop's check, so a window cannot arrive between the two. The
    // windows left closed during the last run, and no other run will see them.
    skippedWindows = add(skippedWindows, unseen);
    unseen = 0;
    busy = false;
  }

  return {
    counters: {
      get failed(): number {
        return failed;
      },
      get skippedWindows(): number {
        return skippedWindows;
      },
    },
    window(window: AggregatedWindow): void {
      if (closed || states.every((state) => state.off)) return;
      history.push(window);
      unseen += 1;
      if (!busy) {
        busy = true;
        idle = drain();
      }
    },
    idle: () => idle,
    async close(): Promise<void> {
      closed = true;
      await idle;
    },
  };
}
