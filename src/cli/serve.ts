import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable, Writable } from 'node:stream';
import { createErrorFrameSymbolizer, type ErrorFrameSymbolizer } from '../analyzer/index.js';
import {
  createCollector,
  createNdjsonDecoder,
  type SymbolizeErrorFrames,
} from '../collector/index.js';
import { createDashboardServer, type DashboardServer } from '../dashboard/index.js';
import { createPharnExporter, type PharnExporter } from '../pharn/index.js';
import { pharnKeySeen } from '../shared/pharn-key.js';
import { repoSubdirPrefixer } from '../shared/repo-subdir.js';
import type { ServeOptions } from './args.js';
import { openInput, type OpenedInput } from './input.js';
import { openOtlp, type OpenedOtlp } from './otlp.js';
import type { OtlpDestination } from './otlp-options.js';
import { createPassthrough } from './passthrough.js';
import { describeError, formatAlert, formatCounts, isDebug, oneLine, writeLine } from './report.js';
import { openRules, type OpenedRules } from './rules.js';

/** Windows kept for replay: five minutes at the default one-second window, as in the README. */
const RING_CAPACITY = 300;
/** Most bytes the `--persist` file holds; compaction keeps the newest windows in half of it. */
export const PERSIST_MAX_BYTES = 16 * 1024 * 1024;
/** How long a graceful shutdown may take before the process is forced out with exit code 1. */
export const SHUTDOWN_TIMEOUT_MS = 5000;
/**
 * When shutdown cuts the rule in flight. A run already started ends within 2 s; only one whose
 * sandbox is still starting takes longer.
 */
const RULES_CUT_MS = 3000;

type SignalSource = {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
};

/** The process-level things `runServe` touches, so its lifecycle can be driven from a test. */
export type ServeIo = {
  env: NodeJS.ProcessEnv;
  stdin: () => Readable;
  /** Where the app's own lines are passed through; `process.stdout`, touched on the first line. */
  output: () => Writable;
  signals: SignalSource;
  write: (text: string) => void;
  forceExit: (code: number) => void;
};

export function defaultServeIo(): ServeIo {
  return {
    env: process.env,
    stdin: () => process.stdin,
    output: () => process.stdout,
    signals: process,
    write: writeLine,
    forceExit: (code) => process.exit(code),
  };
}

/** Why `path` cannot be the repository root, or undefined when it is a directory. */
async function notADirectory(path: string): Promise<string | undefined> {
  try {
    return (await stat(path)).isDirectory() ? undefined : 'not a directory';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'no such directory'
      : describeError(error, false);
  }
}

/** Why `path` cannot be the `--persist` file, or undefined when it is a file or can be made one. */
async function notAWindowFile(path: string): Promise<string | undefined> {
  try {
    return (await stat(path)).isFile() ? undefined : 'not a regular file';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      return describeError(error, false);
    }
  }
  const parent = await notADirectory(dirname(path));
  return parent === undefined ? undefined : `its directory: ${parent}`;
}

/** Why the exporters for `destination` could not be created. */
function otlpProblem(destination: OtlpDestination, error: unknown): string {
  // parseServeArgs has checked the address, so only a header can be wrong. The exporter's message can
  // name that header, and a pasted secret can end up as the name.
  return Object.keys(destination.headers).length > 0 && destination.kind === 'endpoint'
    ? 'cannot use OTEL_EXPORTER_OTLP_HEADERS: a name or value cannot be sent as a header, or the name is reserved (content-type, content-encoding)'
    : `cannot use ${destination.source}: ${describeError(error, false)}`;
}

/** The start line that says where OTLP goes and whether it holds request data. */
function otlpLine({ kind, origin, source }: OtlpDestination): string {
  const to = `sending OTLP metrics and traces to ${origin} (${source})`;
  if (kind === 'observatory') {
    return `${to}: metadata only, no request paths, host name or pid`;
  }
  // The exporters ask the same question for each batch.
  return pharnKeySeen()
    ? `${to}: metadata only, because a pharn.dev key is set`
    : `${to}, with request paths, the host name and the pid`;
}

const SIGNALS: readonly ('SIGINT' | 'SIGTERM')[] = ['SIGINT', 'SIGTERM'];

/**
 * Wires input, decoder, collector and dashboard together and resolves with the exit code once the
 * process has shut down: 0 after a graceful stop, 1 after a runtime failure. Startup failures
 * (unreadable file, port in use) surface before any input is read.
 */
export async function runServe(
  options: ServeOptions,
  io: ServeIo = defaultServeIo(),
): Promise<number> {
  const debug = isDebug(io.env);
  const { write } = io;

  if (options.repoRoot !== undefined) {
    const problem = await notADirectory(options.repoRoot);
    if (problem !== undefined) {
      write(`cannot use --repo-root ${options.repoRoot}: ${problem}`);
      return 1;
    }
  }
  if (options.persist !== undefined) {
    const problem = await notAWindowFile(options.persist);
    if (problem !== undefined) {
      write(`cannot use --persist ${options.persist}: ${problem}`);
      return 1;
    }
  }

  // The pharn.dev link exists only when a key is set: without one, nothing here can send.
  let pharn: PharnExporter | undefined;
  if (options.pharnKey !== undefined) {
    try {
      pharn = createPharnExporter({
        key: options.pharnKey,
        ...(options.pharnUrl === undefined ? {} : { url: options.pharnUrl }),
        // Any other number is refused by createPharnExporter.
        ...(options.pharnSchemaVersion === undefined
          ? {}
          : { schemaVersion: Number(options.pharnSchemaVersion) as 1 | 2 }),
        onError: (error) => write(error.message),
      });
    } catch (error) {
      // The message names the option, never the key or the address.
      write(
        `cannot use PHARGUS_PHARN_KEY, PHARGUS_PHARN_URL or PHARGUS_PHARN_SCHEMA_VERSION: ${describeError(error, false)}`,
      );
      return 2;
    }
  }

  // The OTLP exporters exist only with an endpoint or the observatory opt-in; the key is not one.
  let otlp: OpenedOtlp | undefined;
  if (options.otlp !== undefined) {
    try {
      otlp = openOtlp(options.otlp, write);
    } catch (error) {
      write(otlpProblem(options.otlp, error));
      await pharn?.close();
      return 2;
    }
  }

  let input: OpenedInput;
  try {
    input = await openInput(options.input, io.stdin);
  } catch (error) {
    write(describeError(error, debug));
    await Promise.allSettled([pharn?.close(), otlp?.close()]);
    return 1;
  }

  let rules: OpenedRules | undefined;
  if (options.rules.length > 0) {
    try {
      rules = await openRules(options.rules);
    } catch (error) {
      write(`cannot use --rules: ${oneLine(describeError(error, false))}`);
      await Promise.allSettled([input.close(), pharn?.close(), otlp?.close()]);
      return 2;
    }
  }

  const inRepo = repoSubdirPrefixer(options.repoSubdir, (message) => write(`warning: ${message}`));
  // Error frames are mapped on a Worker Thread, off the collector's pipeline (CORE-523).
  const symbolizer: ErrorFrameSymbolizer | undefined =
    options.repoRoot === undefined
      ? undefined
      : createErrorFrameSymbolizer({ repoRoot: options.repoRoot });
  // The folder is added here, before the collector computes any signature (CORE-1148).
  const symbolizeErrorFrames: SymbolizeErrorFrames | undefined =
    symbolizer === undefined
      ? undefined
      : async (frames) => inRepo(await symbolizer.symbolize(frames));
  const collector = createCollector({
    windowMs: options.windowMs,
    capacity: RING_CAPACITY,
    alerts: options.alerts,
    // Restored on the first input, so the previous commit's windows survive a restart (CORE-528/529).
    ...(options.persist === undefined
      ? {}
      : { persist: { path: options.persist, maxBytes: PERSIST_MAX_BYTES } }),
    ...(symbolizeErrorFrames === undefined ? {} : { symbolizeErrorFrames }),
    ...(rules === undefined
      ? {}
      : { rules: rules.rules, onRuleError: (error) => write(oneLine(error.message)) }),
  });
  collector.subscribe({ alert: (alert) => write(formatAlert(alert)) });
  if (pharn !== undefined) {
    collector.subscribe(pharn.listener);
  }
  for (const listener of otlp?.listeners ?? []) {
    collector.subscribe(listener);
  }
  const passthrough = createPassthrough(io.output, write);
  const decoder = createNdjsonDecoder({
    maxLineBytes: options.maxLineBytes,
    agentOnly: true,
    deopts: true,
    ...(options.passthrough ? { onSkipped: passthrough.onSkipped } : {}),
  });

  // Before the dashboard listens: a client that connects early replays the restored windows too.
  await collector.restore();

  let dashboard: DashboardServer;
  try {
    dashboard = await createDashboardServer({
      collector,
      host: options.host,
      port: options.port,
      ...(options.token === undefined ? {} : { token: options.token }),
      allowedHosts: options.allowedHosts,
      ...(pharn === undefined ? {} : { pharn }),
      onError: (error) => {
        write(`dashboard error: ${describeError(error, debug)}`);
      },
    });
  } catch (error) {
    write(
      `cannot start the dashboard on ${options.host}:${String(options.port)}: ${describeError(error, debug)}`,
    );
    await Promise.allSettled([
      input.close(),
      collector.close(),
      symbolizer?.close(),
      rules?.close(),
      pharn?.close(),
      otlp?.close(),
    ]);
    return 1;
  }

  const counts = (): string => {
    // The agent's drop counters are cumulative: the latest window holds the current totals.
    const agentDropped = collector.windows.snapshot().at(-1)?.dropped;
    return formatCounts({
      invalid: decoder.invalid,
      oversized: decoder.oversized,
      foreign: decoder.foreign,
      ignored: collector.ignored,
      droppedEvents: dashboard.droppedEvents,
      passthroughDropped: passthrough.dropped,
      droppedSamples: agentDropped?.samples ?? 0,
      droppedSpans: agentDropped?.spans ?? 0,
      ...(collector.symbolization === undefined
        ? {}
        : { symbolizeFailed: collector.symbolization.failed }),
      ...(collector.persistence === undefined
        ? {}
        : {
            persistDropped: collector.persistence.dropped,
            persistFailed: collector.persistence.failed,
          }),
      ...(collector.rules === undefined
        ? {}
        : {
            ruleFailed: collector.rules.failed,
            ruleSkippedWindows: collector.rules.skippedWindows,
          }),
      ...(pharn === undefined ? {} : { pharnDropped: pharn.dropped }),
      ...(otlp === undefined ? {} : { otlpSent: otlp.sent, otlpDropped: otlp.dropped }),
    });
  };

  write(`dashboard at ${dashboard.url}`);
  if (options.persist !== undefined) {
    write(`keeping windows in ${options.persist} across restarts`);
  }
  if (pharn !== undefined) {
    write(
      `sending error groups to ${pharn.origin} (PHARGUS_PHARN_KEY is set): class, code, origin, frames, commit and counts, never messages`,
    );
    if (options.repoRoot === undefined) {
      write(
        'warning: PHARGUS_PHARN_KEY is set without --repo-root (or PHARGUS_REPO_ROOT): error frames are sent with no file or line, so pharn.dev cannot match an error to the commit or pull request that caused it, or to a fix run',
      );
    }
  }
  if (options.otlp !== undefined) {
    write(otlpLine(options.otlp));
    const { overridden, source } = options.otlp;
    if (overridden !== undefined) {
      write(
        `warning: ${source} is on and OTLP goes to one destination: ${overridden} and OTEL_EXPORTER_OTLP_HEADERS are ignored`,
      );
    }
  }
  if (options.token !== undefined) {
    write(
      `a token is required: open ${dashboard.url}/login#token=<token> once, or send Authorization: Bearer <token>`,
    );
  }

  const abort = new AbortController();
  let shuttingDown = false;
  let resolveExit: (code: number) => void = () => undefined;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const shutdown = async (code: number): Promise<void> => {
    shuttingDown = true;
    let exitCode = code;
    const timer = setTimeout(() => {
      write(`shutdown did not finish within ${String(SHUTDOWN_TIMEOUT_MS)} ms, forcing exit`);
      write(counts());
      io.forceExit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();

    abort.abort();
    const steps: ReadonlyArray<readonly [string, () => Promise<void>]> = [
      ['input', () => input.close()],
      ['dashboard', () => dashboard.close()],
      [
        'collector',
        async () => {
          const cut = setTimeout(() => void rules?.close(), RULES_CUT_MS);
          try {
            await collector.close();
          } finally {
            clearTimeout(cut);
          }
        },
      ],
      ['symbolizer', () => symbolizer?.close() ?? Promise.resolve()],
      ['rules', () => rules?.close() ?? Promise.resolve()],
    ];
    const closeStep = async (name: string, close: () => Promise<void>): Promise<void> => {
      try {
        await close();
      } catch (error) {
        write(`closing the ${name} failed: ${describeError(error, debug)}`);
        exitCode = 1;
      }
    };
    for (const [name, close] of steps) {
      await closeStep(name, close);
    }
    // Last: the collector has emitted every error, window and span, so the final ones are sent.
    // Together: each may take 2 s, and one after the other could pass SHUTDOWN_TIMEOUT_MS.
    await Promise.all([
      closeStep('pharn.dev link', () => pharn?.close() ?? Promise.resolve()),
      closeStep('OTLP export', () => otlp?.close() ?? Promise.resolve()),
    ]);
    write(counts());
    clearTimeout(timer);
    for (const signal of SIGNALS) {
      io.signals.off(signal, handlers[signal]);
    }
    resolveExit(exitCode);
  };

  const handlers: Record<'SIGINT' | 'SIGTERM', () => void> = {
    SIGINT: () => onSignal('SIGINT'),
    SIGTERM: () => onSignal('SIGTERM'),
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      write(`received ${signal} again during shutdown, exiting now`);
      io.forceExit(1);
      return;
    }
    write(`received ${signal}, shutting down`);
    void shutdown(0);
  };
  for (const signal of SIGNALS) {
    io.signals.on(signal, handlers[signal]);
  }

  pipeline(input.stream, decoder, (records) => collector.consume(records), {
    signal: abort.signal,
  }).then(
    () => {
      write('input ended; still serving the collected data (Ctrl-C to stop)');
      write(counts());
    },
    (error: unknown) => {
      if (shuttingDown) {
        // Aborted by the shutdown that is already under way: expected, not a failure.
        return;
      }
      write(`input failed: ${describeError(error, debug)}`);
      void shutdown(1);
    },
  );

  return exited;
}
