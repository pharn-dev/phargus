/// <reference types="node" />
import { existsSync, fstatSync, write } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { isMainThread } from 'node:worker_threads';
import { createHandledErrorRecorder, setCaptureErrorSink } from './capture-error.js';
import { readCommit, type CommitReading } from './commit.js';
import { loadAgentConfig, readConfigEnv } from './config.js';
import type { AgentConfig } from './config.js';
import { createErrorMonitor, writeFdSync } from './error-monitor.js';
import type { ErrorMonitor, ErrorTarget, StdoutWriter } from './error-monitor.js';
import type { ErrorRecord } from './error-record.js';
import { configureClientTracing } from './http-client-tracing.js';
import {
  DEFAULT_SPAN_BUFFER_SIZE,
  enable as enableTracing,
  disable as disableTracing,
  drainSpans,
  requestTrace,
  setRequestRoute,
  setSpanBufferSize,
} from './http-tracing.js';
import { createNdjsonExporter } from './ndjson-exporter.js';
import { otelTracerRegistered } from './otel-api.js';
import { assertPermission } from './permission.js';
import { setRecordRouteSink } from './record-route.js';
import { requestCount, startRequestCounter, stopRequestCounter } from './request-counter.js';
import { createSamplerController } from './sampler-controller.js';
import type { AgentSample } from './sampler-controller.js';
import type { SpanDrain } from './span-buffer.js';
import { HEADER_RECORD_TYPE, SPAN_RECORD_TYPE } from './span-record.js';
import type {
  AgentLossCounters,
  AgentSampleLine,
  HeaderRecord,
  SpanRecord,
} from './span-record.js';

/** Mode for a newly created output file: owner read/write only. An existing file keeps its mode. */
const AGENT_OUTPUT_FILE_MODE = 0o600;

/** Where a full output file goes: `<file>.1`, replacing an older one. */
export function rotatedOutputPath(file: string): string {
  return `${file}.1`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * An append-mode file that holds at most `maxBytes` (0 = no bound). Each `write()` is one NDJSON
 * line, or the header line and the line after it; before a write that would take the file past the
 * bound, the file is renamed to `<file>.1` and a new `<file>` is opened, so rotation happens between
 * lines and never splits one. Only asynchronous `node:fs/promises` calls are used; lines written
 * meanwhile wait in the stream's buffer and the exporter's bounded lanes.
 */
class BoundedFileOutput extends Writable {
  readonly #file: string;
  readonly #maxBytes: number;
  #handle: FileHandle | undefined;
  #size = 0;

  constructor(file: string, maxBytes: number) {
    super();
    this.#file = file;
    this.#maxBytes = maxBytes;
  }

  override _construct(callback: (error?: Error | null) => void): void {
    this.#open().then(() => {
      callback();
    }, callback);
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.#append(chunk).then(() => {
      callback();
    }, callback);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    const handle = this.#handle;
    this.#handle = undefined;
    if (handle === undefined) {
      callback(error);
      return;
    }
    handle.close().then(
      () => {
        callback(error);
      },
      (closeError: unknown) => {
        callback(error ?? new Error(errorMessage(closeError), { cause: closeError }));
      },
    );
  }

  async #open(): Promise<void> {
    this.#handle = await open(this.#file, 'a', AGENT_OUTPUT_FILE_MODE);
    this.#size = (await this.#handle.stat()).size;
  }

  async #rotate(): Promise<void> {
    const handle = this.#handle;
    this.#handle = undefined;
    await handle?.close();
    const target = rotatedOutputPath(this.#file);
    try {
      await rename(this.#file, target);
    } catch (err) {
      throw new Error(`cannot rotate ${this.#file} to ${target}: ${errorMessage(err)}`, {
        cause: err,
      });
    }
    await this.#open();
  }

  async #append(chunk: Buffer): Promise<void> {
    if (this.#maxBytes > 0 && this.#size > 0 && this.#size + chunk.length > this.#maxBytes) {
      await this.#rotate();
    }
    const handle = this.#handle;
    if (handle === undefined) {
      throw new Error(`output file ${this.#file} is not open`);
    }
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
      offset += bytesWritten;
    }
    this.#size += chunk.length;
  }
}

/**
 * An already-open file descriptor written with asynchronous `fs.write`, which runs on libuv's
 * thread pool, so a write that blocks in the OS blocks a pool thread and never the event loop. One
 * write is in flight at a time; lines written meanwhile wait in the stream's buffer and the
 * exporter's bounded lanes. The descriptor is never closed.
 */
class FdOutput extends Writable {
  readonly #fd: number;
  /** A short write left the chunk in flight part-written; the rest is in flight now. */
  #partWritten = false;

  constructor(fd: number) {
    super();
    this.#fd = fd;
  }

  /**
   * Write `data` to the descriptor before returning, for an uncaught error's line: the process may
   * exit right after, and lines still queued here would then be lost with it. The chunk in flight
   * is one `fs.write` on a pool thread, and a write on a Windows pipe, which is synchronous there,
   * waits for the one already in progress: `data` lands whole before or after that chunk, never
   * inside it. Chunks still in the stream's buffer follow later. Only when a short write has left
   * the chunk in flight part-written would `data` cut into it: then nothing is written and false
   * is returned. A full non-blocking descriptor is retried as `writeFdSync` does.
   */
  writeNow(data: Buffer): boolean {
    if (this.#partWritten) {
      return false;
    }
    writeFdSync(this.#fd, data);
    return true;
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.#writeFrom(chunk, 0, callback);
  }

  #writeFrom(chunk: Buffer, offset: number, callback: (error?: Error | null) => void): void {
    write(this.#fd, chunk, offset, chunk.length - offset, null, (err, bytesWritten) => {
      if (err !== null) {
        callback(err);
        return;
      }
      const next = offset + bytesWritten;
      if (next < chunk.length && bytesWritten > 0) {
        this.#partWritten = true;
        this.#writeFrom(chunk, next, callback);
        return;
      }
      this.#partWritten = false;
      callback(
        next < chunk.length ? new Error(`write to fd ${String(this.#fd)} made no progress`) : null,
      );
    });
  }
}

/**
 * A Writable over the open descriptor `fd` that writes with asynchronous `fs.write`, and whose
 * `writeNow` writes an uncaught error's line synchronously between two of its lines.
 */
export function createFdOutput(fd: number): StdoutWriter {
  return new FdOutput(fd);
}

/**
 * Whether the agent writes stdout through its own `createFdOutput(1)` instead of
 * `process.stdout`: on the main thread on Windows when stdout is a pipe. There Node replaces each
 * write to a stdout pipe with a synchronous write to fd 1, so a stalled reader would stop the
 * whole process once the pipe is full. Elsewhere `process.stdout` already queues in Node.
 */
export function writesStdoutItself(
  platform: NodeJS.Platform,
  mainThread: boolean,
  stdoutMode: () => number,
): boolean {
  return platform === 'win32' && mainThread && isPipeMode(stdoutMode());
}

const S_IFMT = 0o170000;
const S_IFIFO = 0o010000;

/**
 * Whether an `fs.Stats` mode is a pipe. Node's `Stats.isFIFO()` always returns false on Windows,
 * though libuv reports a pipe there with the S_IFIFO bits, so the bits are read directly.
 */
export function isPipeMode(mode: number): boolean {
  return (mode & S_IFMT) === S_IFIFO;
}

function stdoutMode(): number {
  return fstatSync(1).mode;
}

/**
 * Open the NDJSON destination. For 'stdout': `process.stdout`, or on Windows, when stdout is a
 * pipe, the agent's own asynchronous writer on fd 1 (see `writesStdoutItself`). Otherwise an
 * append-mode file (created with mode 0600) that is renamed to `<file>.1` when the next line would
 * take it past `maxBytes` (0 = no bound). Under the Node permission model a file destination needs an
 * `fs.write` grant, and with a bound also `fs.write` on `<file>.1` and `fs.read` on `<file>` (which
 * `rename` checks); a missing grant throws `PharnNodeDiagnosticsPermissionError` before any file is opened.
 */
export function openAgentOutput(output: string, maxBytes: number): StdoutWriter {
  if (output === 'stdout') {
    return writesStdoutItself(process.platform, isMainThread, stdoutMode)
      ? createFdOutput(1)
      : process.stdout;
  }
  assertPermission('fs.write', output);
  if (maxBytes > 0) {
    assertPermission('fs.read', output);
    assertPermission('fs.write', rotatedOutputPath(output));
  }
  return new BoundedFileOutput(output, maxBytes);
}

const AGENT_KEY = Symbol.for('pharn-node-diagnostics.agent');

type AgentGlobal = { [AGENT_KEY]?: true };

let reported = false;

/** Write at most one `[pharn-node-diagnostics]` line per process; reporting itself never throws. */
function reportOnce(err: unknown): void {
  if (reported) {
    return;
  }
  reported = true;
  try {
    const oneLine = errorMessage(err).replace(/\s+/g, ' ').trim();
    process.stderr.write(`[pharn-node-diagnostics] agent disabled: ${oneLine}\n`);
  } catch {
    // Reporting must never throw into the monitored process; stderr is the only channel.
  }
}

/** One `[pharn-node-diagnostics] warning:` line on stderr; it never throws. The value itself is not echoed. */
function warnOnStderr(message: string): void {
  try {
    process.stderr.write(`[pharn-node-diagnostics] warning: ${message}\n`);
  } catch {
    // A warning must never throw into the monitored process; stderr is the only channel.
  }
}

export type AgentExportOptions = {
  /** Bound of each output lane: sample lines and span lines are queued separately. */
  queueBound: number;
  /** Whether a handled error line carries the error's message. */
  includeMessage?: boolean;
};

export type AgentExport = {
  /**
   * Write the header line: the Node.js version, and the reading's commit or its count of an ignored
   * value. With either it is queued now, so a crash before the first sample still names its commit.
   * With neither it is held for the first queued line: a process that writes nothing else stays
   * silent. Call it once, before any sample.
   */
  exportHeader(reading: CommitReading): void;
  /** Move the tracer's buffered spans into the span lane. Throws what the drain throws. */
  flushSpans(): void;
  /** Queue one sample line carrying the cumulative loss counters. */
  exportSample(sample: AgentSample): void;
  /**
   * Queue one handled error line (origin `handled`) in the sample lane, at most
   * HANDLED_ERRORS_PER_SECOND per second; the rest are counted in `dropped.errors`. It belongs to
   * the trace of `request` while that request is in flight, else to the current trace.
   */
  captureError(error: unknown, request?: object): void;
  /** Cumulative integer loss counters, as the next sample line will carry them. */
  readonly dropped: AgentLossCounters;
  /** Flush both lanes and end the destination. */
  stop(): Promise<void>;
  /** The exporter's pipeline() result. */
  readonly done: Promise<void>;
};

/**
 * The agent's output wiring: one NDJSON pipeline with a sample lane and a span lane. Samples are
 * written first and never evicted by spans; each lane drops its own oldest lines when the
 * destination stalls, and every sample line reports the cumulative drops as `dropped`.
 */
export function createAgentExport(
  destination: Writable,
  options: AgentExportOptions,
  drain: () => SpanDrain,
): AgentExport {
  const exporter = createNdjsonExporter(destination, {
    queueBound: options.queueBound,
    // The app's own `process.stdout` is not the agent's to end or to leave listeners on.
    shared: destination === process.stdout,
  });
  // Handled errors share the sample lane: never evicted by spans, and capped before they get there.
  const handled = createHandledErrorRecorder({
    write: (record) => {
      exporter.export(record);
    },
    includeMessage: options.includeMessage ?? false,
  });
  let tracerDrops = 0;
  const lossCounters = (): AgentLossCounters => {
    const counters: AgentLossCounters = {
      samples: exporter.droppedRecords,
      spans: tracerDrops + exporter.droppedSpans,
    };
    if (handled.dropped > 0) {
      counters.errors = handled.dropped;
    }
    return counters;
  };
  return {
    exportHeader(reading: CommitReading): void {
      const header: HeaderRecord = {
        type: HEADER_RECORD_TYPE,
        pid: process.pid,
        nodeVersion: process.versions.node,
      };
      if (reading.commit !== undefined) {
        header.commit = reading.commit;
      }
      if (reading.ignored > 0) {
        header.commitIgnored = reading.ignored;
      }
      if (reading.commit === undefined && reading.ignored === 0) {
        exporter.hold(header);
      } else {
        exporter.export(header);
      }
    },
    flushSpans(): void {
      const result = drain();
      tracerDrops += result.dropped;
      for (const span of result.spans) {
        const record: SpanRecord = { type: SPAN_RECORD_TYPE, pid: process.pid, ...span };
        exporter.exportSpan(record);
      }
    },
    exportSample(sample: AgentSample): void {
      const line: AgentSampleLine = {
        ...sample,
        pid: process.pid,
        requests: requestCount(),
        dropped: lossCounters(),
      };
      exporter.export(line);
    },
    captureError(error: unknown, request?: object): void {
      handled.record(error, request === undefined ? undefined : requestTrace(request));
    },
    get dropped(): AgentLossCounters {
      return lossCounters();
    },
    stop(): Promise<void> {
      return exporter.stop();
    },
    done: exporter.done,
  };
}

let errorReported = false;

/** Write at most one line per process about an error line the agent could not write. */
function reportErrorNotRecorded(err: unknown): void {
  if (errorReported) {
    return;
  }
  errorReported = true;
  try {
    const oneLine = errorMessage(err).replace(/\s+/g, ' ').trim();
    process.stderr.write(`[pharn-node-diagnostics] error not recorded: ${oneLine}\n`);
  } catch {
    // Reporting must never throw into the monitored process; stderr is the only channel.
  }
}

/**
 * An output inside this process, given to `startAgent` in place of the configured one. The caller
 * decides where the lines go; the agent only writes them.
 */
export type InProcessOutput = {
  /** Takes the NDJSON lines. Ended when the agent stops, also when the config file turns it off. */
  destination: Writable;
  /** Takes each uncaught error before returning: the process may exit right after. */
  onUncaughtError(record: ErrorRecord): void;
};

function inProcessErrorTarget(inProcess: InProcessOutput): ErrorTarget {
  return {
    record: (record) => {
      inProcess.onUncaughtError(record);
    },
    includeMessage: false,
  };
}

/**
 * Where an error goes before the config file is read: the output the environment names, else
 * stdout, unless a config file (pinned or in `cwd`) might name another output. Then an error
 * before the file is read is not recorded, rather than written where the file says not to. With an
 * in-process output the file cannot name another, but it can turn the agent off, so the same holds.
 */
export function earlyErrorTarget(
  fromEnv: Partial<AgentConfig>,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  inProcess?: InProcessOutput,
): ErrorTarget | undefined {
  const fileMayChoose =
    env['PHARN_NODE_DIAGNOSTICS_CONFIG'] !== undefined ||
    existsSync(path.join(cwd, 'pharn-node-diagnostics.config.json'));
  if (inProcess !== undefined) {
    return fileMayChoose ? undefined : inProcessErrorTarget(inProcess);
  }
  const output = fromEnv.output ?? (fileMayChoose ? undefined : 'stdout');
  if (output === undefined) {
    return undefined;
  }
  return { output, stdout: process.stdout, includeMessage: fromEnv.errorMessages ?? false };
}

/**
 * A drain that returns the tracer's spans, or none while an OpenTelemetry tracer provider is
 * registered: it traces the same requests (CORE-1133). The skipped spans are not a loss, so they are
 * not counted as dropped. The first time there are any, one line on stderr says so, because a
 * provider does not prove that HTTP is traced.
 */
function createDrainUnlessOtel(): () => SpanDrain {
  let warned = false;
  return () => {
    const drained = drainSpans();
    if (!otelTracerRegistered()) {
      return drained;
    }
    if (!warned && drained.spans.length > 0) {
      warned = true;
      warnOnStderr(
        'an OpenTelemetry tracer provider is registered, so Pharn Node Diagnostics writes no request spans; ' +
          'set PHARN_NODE_DIAGNOSTICS_SPANS_WITH_OTEL=1 to write them',
      );
    }
    return { spans: [], dropped: 0 };
  };
}

/**
 * The drain for this output. An in-process output takes no spans: they stay in the tracer's ring,
 * which is bounded and overwrites itself, and are not counted as dropped.
 */
function drainFor(config: AgentConfig, inProcess: InProcessOutput | undefined): () => SpanDrain {
  if (inProcess !== undefined) {
    return () => ({ spans: [], dropped: 0 });
  }
  return config.spansWithOtel ? drainSpans : createDrainUnlessOtel();
}

/** Stops the agent; resolves once its output has taken every queued line. */
type StopAgent = () => Promise<void>;

/** What stops an agent that is already off: nothing. */
const ALREADY_STOPPED: StopAgent = () => Promise.resolve();

async function start(errors: ErrorMonitor, inProcess?: InProcessOutput): Promise<StopAgent> {
  const config = await loadAgentConfig(process.cwd(), process.env);
  if (!config.enabled || config.output === 'none') {
    errors.remove();
    disableTracing();
    stopRequestCounter();
    inProcess?.destination.end();
    return ALREADY_STOPPED;
  }
  // 0 (here only from the config file: in the environment it never enabled tracing) switches
  // tracing off; the samplers and the request counter still run.
  if (config.spanBuffer === 0) {
    disableTracing();
  } else {
    configureClientTracing(config);
    setSpanBufferSize(config.spanBuffer);
  }
  // pipeline() on a destination that already failed does not settle while its source is idle.
  const failed = inProcess?.destination.errored;
  if (failed) {
    throw failed;
  }
  const destination =
    inProcess?.destination ?? openAgentOutput(config.output, config.outputMaxBytes);
  const output = createAgentExport(
    destination,
    {
      queueBound: config.queueBound,
      includeMessage: inProcess === undefined && config.errorMessages,
    },
    drainFor(config, inProcess),
  );
  const commit = readCommit(process.env);
  if (commit.problem !== undefined) {
    warnOnStderr(commit.problem);
  }
  if (commit.variable !== undefined && commit.ignored > 0) {
    warnOnStderr(
      `ignoring ${commit.variable}: expected 7 to 40 hexadecimal characters; no commit is recorded`,
    );
  }
  output.exportHeader(commit);
  errors.setTarget(
    inProcess === undefined
      ? { output: config.output, stdout: destination, includeMessage: config.errorMessages }
      : inProcessErrorTarget(inProcess),
  );
  let disable = (err: unknown): void => {
    reportOnce(err);
  };
  const flushSpans = (): void => {
    try {
      output.flushSpans();
    } catch (err) {
      disable(err);
    }
  };
  const onBeforeExit = (): void => {
    flushSpans();
  };
  process.once('beforeExit', onBeforeExit);
  const controller = createSamplerController((sample) => {
    // Spans first, so this sample's `dropped` includes the tick's drain; the sample lane is
    // still written ahead of every queued span.
    flushSpans();
    try {
      output.exportSample(sample);
    } catch (err) {
      disable(err);
    }
  });
  // Handled errors go through the same non-blocking queue as samples: the process is not exiting,
  // so nothing is written synchronously. A failure is reported once and never reaches the caller.
  setCaptureErrorSink((error, request) => {
    try {
      output.captureError(error, request);
    } catch (err) {
      reportErrorNotRecorded(err);
    }
  });
  setRecordRouteSink(setRequestRoute);
  const tearDown = (): void => {
    setCaptureErrorSink(undefined);
    setRecordRouteSink(undefined);
    errors.remove();
    controller.stop();
    disableTracing();
    stopRequestCounter();
    process.off('beforeExit', onBeforeExit);
    destination.removeListener('error', disable);
  };
  disable = (err: unknown): void => {
    tearDown();
    reportOnce(err);
  };
  // pipeline() does not settle while the exporter's source is idle, so listen on the destination too.
  destination.once('error', disable);
  output.done.then(undefined, disable);
  controller.start(config.intervalMs);
  return async () => {
    tearDown();
    await output.stop();
  };
}

/**
 * A failed start removes the error listener, switches tracing back off, ends an in-process output and
 * reports once; it never throws.
 */
function failStart(err: unknown, errors?: ErrorMonitor, inProcess?: InProcessOutput): void {
  try {
    inProcess?.destination.end();
    errors?.remove();
    disableTracing();
    stopRequestCounter();
  } catch (disableError) {
    reportOnce(new AggregateError([err, disableError], 'start failed and tracing stayed on'));
    return;
  }
  reportOnce(err);
}

/** Marks this process's agent as started. False when it already was, by either module format. */
export function claimAgent(): boolean {
  const g = globalThis as AgentGlobal;
  if (g[AGENT_KEY] === true) {
    return false;
  }
  g[AGENT_KEY] = true;
  return true;
}

/**
 * Start the agent once per process (shared across ESM/CJS copies via globalThis). Never throws.
 * Worker threads run preloads too but are not sampled: only the main thread starts the agent.
 */
export function startAgentOnce(): void {
  if (!isMainThread) {
    return;
  }
  try {
    if (claimAgent()) {
      startAgent();
    }
  } catch (err) {
    failStart(err);
  }
}

/**
 * Start the agent; the caller has claimed it with `claimAgent`. Never throws. With `openInProcess`
 * every line goes to the output it returns, whatever `output` says, and no spans are written; it is
 * called only when the environment does not turn the agent off. Returns what stops the agent, or
 * undefined when it did not start.
 */
export function startAgent(openInProcess?: () => InProcessOutput): StopAgent | undefined {
  let errors: ErrorMonitor | undefined;
  let inProcess: InProcessOutput | undefined;
  try {
    // Off in the environment means off: no patch and no config file lookup. Unknown variables are
    // warned about later by loadAgentConfig; an invalid value throws and is reported below.
    const fromEnv = readConfigEnv(process.env, process.cwd(), () => {});
    if (fromEnv.enabled === false || fromEnv.output === 'none') {
      return undefined;
    }
    inProcess = openInProcess?.();
    startRequestCounter();
    // Trace from the first tick: requests that arrive while the config loads still get spans.
    // The buffer is bounded, and tracing is switched off again if the agent ends up disabled.
    // PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0 means no tracing at all; the request counter still runs.
    if (fromEnv.spanBuffer !== 0) {
      configureClientTracing(fromEnv);
      enableTracing({ spanBufferSize: fromEnv.spanBuffer ?? DEFAULT_SPAN_BUFFER_SIZE });
    }
    // Errors from the first tick on: an app that throws while the config loads is still seen.
    errors = createErrorMonitor(reportErrorNotRecorded);
    errors.setTarget(earlyErrorTarget(fromEnv, process.env, process.cwd(), inProcess));
    const monitor = errors;
    const output = inProcess;
    const started = start(monitor, output).catch((err: unknown) => {
      failStart(err, monitor, output);
      return ALREADY_STOPPED;
    });
    return async () => {
      const stop = await started;
      await stop();
    };
  } catch (err) {
    failStart(err, errors, inProcess);
    return undefined;
  }
}
