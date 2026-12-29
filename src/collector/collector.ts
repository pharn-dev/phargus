import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { HeaderRecord, SpanRecord } from '../agent/index.js';
import { isErrorRecord, type ErrorRecord } from '../agent/error-record.js';
import { createRecordGuard, type IgnoredRecordHandler } from './record-guard.js';
import { createAlertEvaluatorState, evaluateAlerts, type Alert } from './alert-evaluator.js';
import { validateAlertRules, type AlertRule } from './alert-rules.js';
import type { AlertSink, SinkErrorHandler } from './alert-sink.js';
import { createSinkDispatcher } from './sink-dispatcher.js';
import { createRingBuffer, type RingBuffer } from './ring-buffer.js';
import type { AggregatedWindow } from './window.js';
import { createWindowAggregator } from './window-aggregator.js';
import { createWindowStore, type PersistOptions } from './window-store.js';
import { createPersistQueue, DEFAULT_PERSIST_QUEUE_SIZE } from './persist-queue.js';
import type { CommitRequests } from './commit-requests.js';
import { createNewSinceCommitTracker } from './new-since-commit.js';
import { createRunProcesses } from './run-processes.js';
import { compareCommits, type CommitRegressionReport } from './commit-regression.js';
import {
  createErrorSymbolizationStage,
  symbolizationWarning,
  type SymbolizeErrorFrames,
  type ErrorSymbolization,
} from './error-symbolization.js';
import {
  checkWindowRules,
  createRuleRuns,
  MAX_RULE_WINDOWS,
  type RuleRunCounters,
  type WindowRule,
} from './rule-runs.js';

export const DEFAULT_SPAN_CAPACITY = 1024;

export type CollectorOptions = {
  windowMs: number;
  capacity: number;
  spanCapacity?: number;
  alerts?: readonly AlertRule[];
  sinks?: readonly AlertSink[];
  onSinkError?: SinkErrorHandler;
  persist?: PersistOptions;
  /**
   * Called once per record `consume()` skips, after `ignored` is incremented. Foreign records
   * (not agent data), malformed ones (agent-shaped but unusable) and samples and spans from a
   * process other than the first `pid` a run saw (`other-process`) are skipped and counted, never
   * thrown. A hook that throws rejects `consume()` with that error.
   */
  onIgnored?: IgnoredRecordHandler;
  /**
   * Maps each error's frames to source positions, off the stream pipeline (CORE-523): build one
   * with `createErrorFrameSymbolizer` from `pharn-node-diagnostics/analyzer`, which runs on a Worker
   * Thread, and close it after the collector. Absent, frames stay as the agent wrote them.
   */
  symbolizeErrorFrames?: SymbolizeErrorFrames;
  /**
   * Rules run over the windows closed since the collector was created (the newest 300, or
   * `capacity` if smaller), off the stream pipeline, one run at a time. New findings are raised as
   * `kind: 'rule'` alerts. A rule that fails 3 times in a row is off for the collector's life.
   * Build each `run` with a `createPluginRunner` from `pharn-node-diagnostics/plugin-runner`, and close
   * that runner after the collector.
   */
  rules?: readonly WindowRule[];
  /** Told a rule's first failure and when it is turned off; without it, a process warning. */
  onRuleError?: (error: Error, ruleId: string) => void;
};

/** Live view over the window store; counters are integers. */
export type WindowPersistence = {
  readonly path: string;
  readonly maxBytes: number;
  readonly skipped: number;
  readonly restored: number;
  readonly bytes: number;
  /** Windows dropped from a full persistence queue (integer, saturating). */
  readonly dropped: number;
  /**
   * Persistence failures, counted and warned about but never thrown (integer, saturating): windows
   * whose append (or the compaction it triggered) failed, windows that arrived after `close()`, and
   * a file that could not be restored or released.
   */
  readonly failed: number;
  /**
   * The newest `limit` persisted windows that hold samples (one of only errors is skipped) and whose
   * `start` is below `before`, in file order. Each call scans the file. Rejects when it cannot be
   * read (not counted in `failed`) or `signal` aborts; no file gives [].
   */
  readBefore(before: number, limit: number, signal?: AbortSignal): Promise<AggregatedWindow[]>;
};

export type Collector = {
  readonly windows: RingBuffer<AggregatedWindow>;
  readonly alerts: RingBuffer<Alert>;
  readonly spans: RingBuffer<SpanRecord>;
  readonly sinks: readonly AlertSink[];
  readonly persistence: WindowPersistence | undefined;
  /** Records `consume()` skipped (any `IgnoredReason`), across all runs (integer, saturating). */
  readonly ignored: number;
  /** Error symbolization counters across all runs; undefined without `symbolizeErrorFrames`. */
  readonly symbolization: ErrorSymbolization | undefined;
  /** Counters of the `rules` runs; undefined without `rules`. */
  readonly rules: RuleRunCounters | undefined;
  /**
   * The running commit against the previous one, over the windows kept (advisory), as of the
   * latest window; undefined until a window names a commit and an earlier kept window names another.
   */
  readonly regression: CommitRegressionReport | undefined;
  subscribe(listener: CollectorListener): () => void;
  /**
   * Restores the windows in the `persist` file into `windows`, once (the first `consume()` calls it
   * too). Resolves at once without `persist` and never rejects: a file that cannot be read is
   * counted in `persistence.failed`. Await it before a dashboard serves, so its replay holds them.
   */
  restore(): Promise<void>;
  consume(source: Readable | AsyncIterable<unknown>): Promise<void>;
  close(): Promise<void>;
};

/** A live observer of the collector's recorded windows, alerts, spans, errors and request counts. */
export type CollectorListener = {
  /**
   * The followed process's header line: its Node.js version and commit. It comes before the
   * process's samples, spans and handled errors; an uncaught error can come first. Not called for
   * another process's header line, whose commit is on the errors and requests below.
   */
  header?(header: HeaderRecord): void;
  window?(window: AggregatedWindow): void;
  alert?(alert: Alert): void;
  span?(span: SpanRecord): void;
  /**
   * Every error line the collector keeps, of every process on the stream, one call each, before it
   * goes into a window: with the commit its own process named and, with `symbolizeErrorFrames`, its
   * symbolized frames. A window lists only its first 10 errors; this sees all of them.
   */
  error?(error: ErrorRecord): void;
  /**
   * Each time a process on the stream reports requests it served: those since its previous report,
   * with the commit it named. They come from the agent's request counter, so tracing may be off
   * (CORE-1147).
   */
  requests?(added: CommitRequests): void;
  /** After each window, when `collector.regression` has a report: that report. */
  regression?(report: CommitRegressionReport): void;
};

/**
 * `record` with its process's commit attached, as a new object, or `record` itself when that
 * process wrote no commit. Every record the collector keeps from a run goes through here, so a
 * new record kind gets the commit the same way windows and spans do.
 */
export function withCommit<T extends object>(
  record: T,
  commit: string | undefined,
): T & { commit?: string } {
  return commit === undefined ? record : { ...record, commit };
}

/** A sink is an object with `send` and `close`; a configuration object is told its factory. */
function checkSink(sink: unknown, index: number): AlertSink {
  const { send, close, type } = (sink ?? {}) as Record<string, unknown>;
  if (typeof send === 'function' && typeof close === 'function') {
    return sink as AlertSink;
  }
  const factory =
    typeof type === 'string' && ['stdout', 'file', 'webhook'].includes(type)
      ? `create${type.charAt(0).toUpperCase()}${type.slice(1)}Sink`
      : 'createStdoutSink, createFileSink or createWebhookSink';
  throw new TypeError(`sinks[${String(index)}] is not an alert sink: build it with ${factory}`);
}

export function createCollector(options: CollectorOptions): Collector {
  const { windowMs, capacity } = options;
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
    throw new RangeError('windowMs must be a positive safe integer');
  }
  // Validated once here; every consume() reuses the resolved rules.
  const rules = validateAlertRules(options.alerts ?? []);
  const { onIgnored } = options;
  if (onIgnored !== undefined && typeof onIgnored !== 'function') {
    throw new TypeError('onIgnored must be a function');
  }
  const { symbolizeErrorFrames } = options;
  if (symbolizeErrorFrames !== undefined && typeof symbolizeErrorFrames !== 'function') {
    throw new TypeError('symbolizeErrorFrames must be a function');
  }
  const { onRuleError } = options;
  if (onRuleError !== undefined && typeof onRuleError !== 'function') {
    throw new TypeError('onRuleError must be a function');
  }
  const windowRules = options.rules === undefined ? undefined : checkWindowRules(options.rules);
  const symbolizationCounters = { symbolized: 0, failed: 0, skipped: 0 };
  const symbolization: ErrorSymbolization | undefined =
    symbolizeErrorFrames === undefined
      ? undefined
      : {
          get symbolized(): number {
            return symbolizationCounters.symbolized;
          },
          get failed(): number {
            return symbolizationCounters.failed;
          },
          get skipped(): number {
            return symbolizationCounters.skipped;
          },
        };
  let ignored = 0;
  let regression: CommitRegressionReport | undefined;
  const windows = createRingBuffer<AggregatedWindow>(capacity);
  const alerts = createRingBuffer<Alert>(capacity);
  const spans = createRingBuffer<SpanRecord>(options.spanCapacity ?? DEFAULT_SPAN_CAPACITY);
  // One alert state for every consume(): a rule firing at the end of one run stays firing.
  const alertState = createAlertEvaluatorState(rules.length);
  if (options.sinks !== undefined && !Array.isArray(options.sinks)) {
    throw new TypeError('sinks must be an array');
  }
  const sinks = (options.sinks ?? []).map(checkSink);
  const dispatcher = createSinkDispatcher(sinks, options.onSinkError);
  // One memory for every consume(): a commit change is seen across runs (CORE-528).
  const newSinceCommit = createNewSinceCommitTracker(
    options.persist === undefined ? 'since-start' : 'persisted',
  );
  const store =
    options.persist === undefined ? undefined : createWindowStore({ ...options.persist, capacity });
  const queue =
    store === undefined
      ? undefined
      : createPersistQueue({
          append: (window) => store.append(window),
          // Only `undefined` means "default"; anything else reaches the validator.
          maxQueueSize:
            options.persist?.maxQueueSize === undefined
              ? DEFAULT_PERSIST_QUEUE_SIZE
              : options.persist.maxQueueSize,
        });
  const persistence: WindowPersistence | undefined =
    store === undefined || queue === undefined
      ? undefined
      : {
          path: store.path,
          maxBytes: store.maxBytes,
          get skipped(): number {
            return store.skipped;
          },
          get restored(): number {
            return store.restored;
          },
          get bytes(): number {
            return store.bytes;
          },
          get dropped(): number {
            return queue.dropped;
          },
          get failed(): number {
            return queue.failed;
          },
          readBefore: (before, limit, signal) => store.readBefore(before, limit, signal),
        };
  let restoring: Promise<void> | undefined;
  const restoreOnce = (): Promise<void> => {
    if (store === undefined) {
      return Promise.resolve();
    }
    // A file that cannot be read is a persistence failure like any other: counted and warned
    // about, and the collector starts without the persisted windows.
    restoring ??= store.restore().then(
      (restored) => {
        for (const window of restored) {
          windows.push(window);
          newSinceCommit.restore(window);
        }
      },
      (error: unknown) => {
        queue?.report(error);
      },
    );
    return restoring;
  };
  const listeners = new Set<CollectorListener>();
  /** Calls `event` on every listener; a listener that throws is reported and the rest still run. */
  const emit = <E extends keyof CollectorListener>(
    event: E,
    value: Parameters<Required<CollectorListener>[E]>[0],
  ): void => {
    for (const listener of [...listeners]) {
      try {
        (listener[event] as ((v: typeof value) => void) | undefined)?.call(listener, value);
      } catch (error) {
        process.emitWarning(
          `collector listener threw: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };
  /** Keeps, notifies and sends one alert, whatever raised it. */
  const raise = (alert: Alert): void => {
    alerts.push(alert);
    emit('alert', alert);
    dispatcher.deliver(alert);
  };
  const ruleRuns =
    windowRules === undefined
      ? undefined
      : createRuleRuns({
          rules: windowRules,
          historySize: Math.min(capacity, MAX_RULE_WINDOWS),
          raise,
          onError: onRuleError,
        });

  return {
    windows,
    alerts,
    spans,
    sinks,
    persistence,
    get ignored(): number {
      return ignored;
    },
    symbolization,
    rules: ruleRuns?.counters,
    get regression(): CommitRegressionReport | undefined {
      return regression;
    },
    restore: restoreOnce,
    subscribe(listener: CollectorListener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    async consume(source: Readable | AsyncIterable<unknown>): Promise<void> {
      const processOf = createRunProcesses((requests, dropped, commit) => {
        const added = withCommit({ requests, dropped }, commit);
        if (commit === followed.commit) newSinceCommit.requests(added);
        emit('requests', added);
      });
      // The process that windows and spans follow. "New since this commit" compares its commit with
      // the one before, so what other processes add on another commit (a rolling restart) stays out.
      const followed = processOf(undefined);
      const guard = createRecordGuard({
        skip(record, reason) {
          ignored = ignored >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : ignored + 1;
          onIgnored?.(record, reason);
        },
        header(header, other) {
          const writer = processOf(other);
          writer.commit = header.commit;
          // Written once, before the process's samples and spans: a new process, also with the old pid.
          writer.meter.header();
          if (other === undefined) emit('header', header);
        },
        sample(sample, other) {
          processOf(other).meter.sample(sample);
        },
        span(span, other) {
          // An outgoing request is not one the process received.
          const counted = span.kind !== 'client';
          if (other !== undefined) {
            if (counted) processOf(other).meter.span(span.startTimeMs);
            return;
          }
          const stored = withCommit(span, followed.commit);
          spans.push(stored);
          if (counted) followed.meter.span(span.startTimeMs);
          emit('span', stored);
        },
        // Stamped here, in stream order: a later header line with the same pid cannot rename it.
        error: (error, other) => withCommit(error, processOf(other).commit),
      });
      // Off the pipeline: a pending symbolization never holds back the records behind it. The first
      // failure of a run is warned about; every failure is counted in `symbolization.failed`.
      let warned = false;
      const symbolizeErrors =
        symbolizeErrorFrames === undefined
          ? undefined
          : createErrorSymbolizationStage(symbolizeErrorFrames, symbolizationCounters, (error) => {
              if (!warned) {
                warned = true;
                process.emitWarning(symbolizationWarning(error));
              }
            });
      // Every error, after symbolization, to the listeners: an exporter counts all of them.
      const emitErrors = new Transform({
        objectMode: true,
        transform(record: unknown, _encoding, callback): void {
          if (isErrorRecord(record)) {
            if (record.commit === followed.commit) newSinceCommit.error(record);
            emit('error', record);
          }
          callback(null, record);
        },
      });
      const aggregator = createWindowAggregator({ windowMs });
      const recordWindows = new Transform({
        objectMode: true,
        transform(closed: AggregatedWindow, _encoding, callback): void {
          try {
            const window = withCommit(closed, followed.commit);
            windows.push(window);
            // Hands the window to the persistence queue without waiting for the disk.
            queue?.push(window);
            emit('window', window);
            ruleRuns?.window(window);
            for (const alert of newSinceCommit.window(window)) raise(alert);
            // A window naming no commit has no running commit to compare: skip the copy.
            regression =
              window.commit === undefined ? undefined : compareCommits(windows.snapshot());
            if (regression !== undefined) emit('regression', regression);
            callback(null, window);
          } catch (error) {
            callback(error as Error);
          }
        },
      });
      try {
        await restoreOnce();
        const head = symbolizeErrors === undefined ? [] : [symbolizeErrors];
        await pipeline(
          source,
          guard,
          ...head,
          emitErrors,
          aggregator,
          recordWindows,
          evaluateAlerts(rules, alertState),
          async function (emitted: AsyncIterable<unknown>) {
            for await (const alert of emitted) {
              raise(alert as Alert);
            }
          },
        );
      } finally {
        // The last windows' runs may still raise alerts for the sinks.
        await ruleRuns?.idle();
        await dispatcher.settle();
        // Windows still queued are attempted before the file is released. A persistence failure is
        // counted in `persistence.failed` and warned about, never thrown: it cannot stop consume().
        await queue?.drained();
        if (store !== undefined) {
          try {
            await store.release();
          } catch (releaseError) {
            queue?.report(releaseError);
          }
        }
      }
    },
    async close(): Promise<void> {
      // First, so the alert of a run in flight still reaches the sinks.
      await ruleRuns?.close();
      await dispatcher.close();
      // Stops accepting windows, then lets the queued appends finish, so no queued window is lost
      // to the latch below and a still-running consume() cannot keep the drain open.
      await queue?.close();
      // Latches the store: a consume() still running cannot reopen the file after close().
      await store?.close();
    },
  };
}
