import { pipeline } from 'node:stream/promises';
import type { MessagePort } from 'node:worker_threads';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import { HEADER_RECORD_TYPE, type HeaderRecord } from '../agent/span-record.js';
import { mapErrorFramesInProcess } from '../analyzer/error-frames-in-process.js';
import { createCollector } from '../collector/collector.js';
import { createNdjsonDecoder } from '../collector/ndjson-decoder.js';
import { createPharnExporter } from '../pharn/exporter.js';
import { repoSubdirPrefixer } from '../shared/repo-subdir.js';
import { NOT_SENT, SENT, TAKEN, type ToWorker, type WorkerInput } from './protocol.js';
import { reasonOf, report } from './report.js';

/** Nothing reads the windows here: the collector keeps one, over a minute. */
const WINDOW_MS = 60_000;
/** Per request. Shorter than the exporter's default: a request in flight delays the next one. */
const SEND_TIMEOUT_MS = 5000;
/** How long the last requests may take. The main thread waits 2 s in all when the process exits. */
const CLOSE_TIMEOUT_MS = 1500;

/**
 * The observatory in its worker thread: the agent's lines through a collector, which maps error
 * frames and counts requests, into the pharn.dev exporter. It runs until the end message, then sends
 * what is left, stores the outcome in `done` and calls `exit`, which ends only this thread. Never
 * rejects.
 */
export async function runObservatory(
  port: MessagePort,
  { settings, done }: WorkerInput,
  exit: (code: number) => void,
): Promise<void> {
  const { repoRoot, repoSubdir, commit } = settings;
  let ending = false;
  let droppedBefore = 0;
  let failedAtEnd = false;
  let code = 1;
  let outcome = NOT_SENT;
  try {
    const exporter = createPharnExporter({
      key: settings.key,
      ...(settings.url === undefined ? {} : { url: settings.url }),
      schemaVersion: settings.schemaVersion,
      timeoutMs: SEND_TIMEOUT_MS,
      closeTimeoutMs: CLOSE_TIMEOUT_MS,
      onError: (error) => {
        // Once the end has come, the main thread reports the outcome: it may be blocked in its exit
        // listener, and then a line written here would not be printed.
        if (ending) failedAtEnd = true;
        else report(error.message);
      },
    });
    const inRepo = repoSubdirPrefixer(repoSubdir, (message) => report(`warning: ${message}`));
    const collector = createCollector({
      windowMs: WINDOW_MS,
      capacity: 1,
      spanCapacity: 1,
      symbolizeErrorFrames: async (frames) =>
        inRepo(await mapErrorFramesInProcess(frames, { repoRoot })),
    });
    collector.subscribe(exporter.listener);
    const decoder = createNdjsonDecoder();
    // First, so that an error thrown before the agent has read its config names its commit too. The
    // agent's own header follows before any sample, and repeats it.
    const header: HeaderRecord = {
      type: HEADER_RECORD_TYPE,
      pid: process.pid,
      nodeVersion: process.versions.node,
      ...(commit === undefined ? {} : { commit }),
    };
    decoder.write(encodeNdjsonLine(header));
    port.on('message', (message: ToWorker) => {
      if ('end' in message) {
        ending = true;
        droppedBefore = exporter.dropped;
        decoder.end();
        return;
      }
      decoder.write(message.lines, (error) => {
        // An error here also fails the pipeline below, which reports it.
        if (!error) port.postMessage(TAKEN);
      });
    });
    port.on('messageerror', (error: unknown) => {
      // Fails the pipeline below, also while it waits for lines.
      decoder.destroy(new Error(`a message could not be read: ${reasonOf(error)}`));
    });
    report(
      `sending error groups and request counts to ${exporter.origin} (PHARN_NODE_DIAGNOSTICS_PHARN_KEY is set): ` +
        'class, code, origin, frames, commit and counts, never messages',
    );
    await pipeline(decoder, (records) => collector.consume(records));
    await collector.close();
    await exporter.close();
    if (!failedAtEnd && exporter.dropped === droppedBefore) outcome = SENT;
    code = 0;
  } catch (error) {
    report(`the observatory stopped: ${reasonOf(error)}`);
  } finally {
    Atomics.store(done, 0, outcome);
    Atomics.notify(done, 0);
  }
  exit(code);
}
