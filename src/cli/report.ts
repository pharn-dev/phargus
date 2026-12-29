import type { Alert, RuleAlert } from '../collector/index.js';

/** A sink for the CLI's diagnostics: stderr in production, a collector array in tests. */
export type LineWriter = (text: string) => void;

export type Counts = {
  invalid: number;
  oversized: number;
  foreign: number;
  ignored: number;
  droppedEvents: number;
  passthroughDropped: number;
  droppedSamples: number;
  droppedSpans: number;
  /** Errors whose frames could not be symbolized; present only with `--repo-root`. */
  symbolizeFailed?: number;
  /** Windows dropped from, and failures of, window persistence; present only with `--persist`. */
  persistDropped?: number;
  persistFailed?: number;
  /** Rule runs that failed and windows no run saw; present only with `--rules`. */
  ruleFailed?: number;
  ruleSkippedWindows?: number;
  /** Errors the pharn.dev link did not deliver; present only with `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`. */
  pharnDropped?: number;
  /** Redacted error messages sent, and lost; present only with `PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES` on. */
  messagesSent?: number;
  messagesDropped?: number;
  /** Windows and spans sent over OTLP, and lost (see `OpenedOtlp`); present only with OTLP on. */
  otlpSent?: number;
  otlpDropped?: number;
};

/** True when `PHARN_NODE_DIAGNOSTICS_DEBUG` is set to anything non-empty. */
export function isDebug(env: NodeJS.ProcessEnv): boolean {
  const value = env['PHARN_NODE_DIAGNOSTICS_DEBUG'];
  return value !== undefined && value !== '';
}

/** One `pharn-node-diagnostics: ...` diagnostic line on stderr. */
export function writeLine(text: string): void {
  process.stderr.write(`pharn-node-diagnostics: ${text}\n`);
}

/** The `counts:` line; integers only, names fixed so a script can parse it. */
export function formatCounts(counts: Counts): string {
  return (
    `counts: decoder.invalid=${String(counts.invalid)} decoder.oversized=${String(counts.oversized)}` +
    ` decoder.foreign=${String(counts.foreign)} collector.ignored=${String(counts.ignored)}` +
    ` dashboard.droppedEvents=${String(counts.droppedEvents)}` +
    ` passthrough.dropped=${String(counts.passthroughDropped)}` +
    ` agent.droppedSamples=${String(counts.droppedSamples)} agent.droppedSpans=${String(counts.droppedSpans)}` +
    (counts.symbolizeFailed === undefined
      ? ''
      : ` collector.symbolizeFailed=${String(counts.symbolizeFailed)}`) +
    (counts.persistDropped === undefined
      ? ''
      : ` collector.persistDropped=${String(counts.persistDropped)}`) +
    (counts.persistFailed === undefined
      ? ''
      : ` collector.persistFailed=${String(counts.persistFailed)}`) +
    (counts.ruleFailed === undefined ? '' : ` collector.ruleFailed=${String(counts.ruleFailed)}`) +
    (counts.ruleSkippedWindows === undefined
      ? ''
      : ` collector.ruleSkippedWindows=${String(counts.ruleSkippedWindows)}`) +
    (counts.pharnDropped === undefined ? '' : ` pharn.dropped=${String(counts.pharnDropped)}`) +
    (counts.messagesSent === undefined
      ? ''
      : ` pharn.messagesSent=${String(counts.messagesSent)}`) +
    (counts.messagesDropped === undefined
      ? ''
      : ` pharn.messagesDropped=${String(counts.messagesDropped)}`) +
    (counts.otlpSent === undefined ? '' : ` otlp.sent=${String(counts.otlpSent)}`) +
    (counts.otlpDropped === undefined ? '' : ` otlp.dropped=${String(counts.otlpDropped)}`)
  );
}

/** Longest rule text put on one stderr line. */
const MAX_LINE_CHARS = 1000;

/** `text` as one bounded line: a rule's text must not add lines, drive the terminal or reorder it. */
export function oneLine(text: string): string {
  return (
    text
      .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_C}]+/gu, ' ')
      .slice(0, MAX_LINE_CHARS)
      // Half of a surrogate pair the cut left behind.
      .replace(/[\uD800-\uDBFF]$/, '')
  );
}

function formatRuleAlert(alert: RuleAlert): string {
  const prefix = `alert ${alert.state} rule "${oneLine(alert.ruleId)}"`;
  if (alert.state === 'resolved') {
    return `${prefix}: no new findings`;
  }
  const last = alert.findings.at(-1);
  const more = alert.count - 1;
  const rest = more > 0 ? ` (+${String(more)} more finding${more === 1 ? '' : 's'})` : '';
  return `${prefix}: ${oneLine(last?.message ?? '')} in the window starting ${String(last?.windowStart)}${rest}`;
}

/**
 * The stderr line for one alert edge, e.g.
 * `alert firing "eventLoop.p99>50ms": eventLoop.p99 is 61000000 in the window starting 1700000001000`,
 * or, for an error first seen on a new commit,
 * `alert firing new-since-commit: TypeError v1:… first seen on commit fa1eade (not on 0c2b9e4)`,
 * or, for a `--rules` rule,
 * `alert firing rule "slow": <last finding's message> in the window starting 1700000003000 (+2 more findings)`.
 */
export function formatAlert(alert: Alert): string {
  if ('kind' in alert) {
    if (alert.kind === 'rule') {
      return formatRuleAlert(alert);
    }
    return (
      `alert firing new-since-commit: ${alert.class} ${alert.signature} first seen on commit` +
      ` ${alert.commit} (not on ${alert.previousCommit})`
    );
  }
  return (
    `alert ${alert.state} "${alert.ruleId}": ${alert.metric} is ${String(alert.observed)}` +
    ` in the window starting ${String(alert.windowStart)}`
  );
}

/** The message of an error, or its stack when debugging. Never includes a token. */
export function describeError(error: unknown, debug: boolean): string {
  if (error instanceof Error) {
    return debug && error.stack !== undefined ? error.stack : error.message;
  }
  return String(error);
}
