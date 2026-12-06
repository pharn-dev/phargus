import type { Alert } from '../collector/index.js';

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
  /** Errors the pharn.dev link did not deliver; present only with `PHARGUS_PHARN_KEY`. */
  pharnDropped?: number;
};

/** True when `PHARGUS_DEBUG` is set to anything non-empty. */
export function isDebug(env: NodeJS.ProcessEnv): boolean {
  const value = env['PHARGUS_DEBUG'];
  return value !== undefined && value !== '';
}

/** One `phargus: ...` diagnostic line on stderr. */
export function writeLine(text: string): void {
  process.stderr.write(`phargus: ${text}\n`);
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
    (counts.pharnDropped === undefined ? '' : ` pharn.dropped=${String(counts.pharnDropped)}`)
  );
}

/**
 * The stderr line for one alert edge, e.g.
 * `alert firing "eventLoop.p99>50ms": eventLoop.p99 is 61000000 in the window starting 1700000001000`,
 * or, for an error first seen on a new commit,
 * `alert firing new-since-commit: TypeError v1:… first seen on commit fa1eade (not on 0c2b9e4)`.
 */
export function formatAlert(alert: Alert): string {
  if ('kind' in alert) {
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
