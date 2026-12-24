import { join } from 'node:path';
import { Writable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import type { InProcessOutput } from '../agent/auto-start.js';
import { createBoundedQueue } from '../agent/bounded-queue.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import { isPermissionModelEnabled } from '../agent/permission.js';
import { threadExecArgv } from '../analyzer/worker-exec-argv.js';
import { DEFAULT_RESOURCE_LIMITS } from '../analyzer/worker-pool.js';
import { callerDirectory } from '../shared/module-directory.js';
import { PENDING, SENT, type ToWorker, type WorkerInput } from './protocol.js';
import { reasonOf } from './report.js';
import type { ObservatorySettings } from './settings.js';

/** Lines waiting for the worker; when full, the oldest is dropped. */
export const MAX_QUEUED_LINES = 256;
/** Longest the process's exit waits for the worker to send what is left. */
export const EXIT_FLUSH_MS = 2000;
/** Longest `close()` waits for the worker before it terminates it. */
export const CLOSE_TIMEOUT_MS = 5000;

/** The built worker file. There is none next to the TypeScript source. */
function bundledWorkerFile(): string {
  const directory = callerDirectory();
  if (directory === undefined) throw new Error('the observatory could not find its worker file');
  return join(directory, 'workers', 'observatory.worker.js');
}

function startWorker(file: string, workerData: WorkerInput): Worker {
  return new Worker(file, {
    workerData,
    execArgv: threadExecArgv(),
    // The app's preloads stay out of this thread, those in NODE_OPTIONS too. Under the permission
    // model its flags may be in there, and must hold in the thread.
    ...(isPermissionModelEnabled() ? {} : { env: { ...process.env, NODE_OPTIONS: '' } }),
    resourceLimits: { ...DEFAULT_RESOURCE_LIMITS },
  });
}

/**
 * The agent's output for the in-process mode: a worker thread that collects and sends. Lines wait in
 * one bounded queue, at most one batch is on its way to the worker, and nothing here waits for it
 * except the process's exit (at most EXIT_FLUSH_MS) and the end of the output. Neither the worker
 * nor a timer keeps the process alive. When the worker fails the output is destroyed with the
 * reason, which turns the agent off; the worker is not started again.
 */
export function openWorkerOutput(
  settings: ObservatorySettings,
  report: (message: string) => void,
  workerFile: string = bundledWorkerFile(),
): InProcessOutput {
  const done = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = startWorker(workerFile, { settings, done });
  const queue = createBoundedQueue<string>(MAX_QUEUED_LINES);
  let inFlight = false;
  let ended = false;
  let dropped = 0;

  const post = (message: ToWorker): void => {
    worker.postMessage(message);
  };
  const postQueued = (): void => {
    if (queue.size === 0) return;
    inFlight = true;
    post({ lines: queue.take(MAX_QUEUED_LINES).join('') });
  };
  const add = (line: string): void => {
    // Nothing follows the end (see ToWorker).
    if (ended) return;
    if (queue.push(line) !== undefined) {
      dropped += 1;
      if (dropped === 1) {
        report(
          `warning: more than ${String(MAX_QUEUED_LINES)} lines wait for the observatory's worker thread; dropping the oldest`,
        );
      }
    }
    if (!inFlight) postQueued();
  };
  const end = (): void => {
    if (ended) return;
    ended = true;
    postQueued();
    post({ end: true });
  };
  const reportLosses = (): void => {
    if (dropped > 0) {
      report(
        `${String(dropped)} lines were dropped before the observatory's worker thread took them`,
      );
    }
    if (Atomics.load(done, 0) !== SENT) {
      report('not every error and request count of the last seconds could be sent');
    }
  };
  // The process ends right after its exit listeners, so this one blocks until the worker is done.
  const onExit = (): void => {
    end();
    Atomics.wait(done, 0, PENDING, EXIT_FLUSH_MS);
    reportLosses();
  };

  const destination = new Writable({
    decodeStrings: false,
    write(chunk: string | Buffer, _encoding, callback) {
      add(chunk.toString());
      callback();
    },
    final(callback) {
      // Now the process waits for the worker, for at most CLOSE_TIMEOUT_MS.
      worker.ref();
      const timer = setTimeout(() => {
        worker.terminate().catch((error: unknown) => {
          report(`the observatory's worker thread could not be ended: ${reasonOf(error)}`);
        });
      }, CLOSE_TIMEOUT_MS);
      timer.unref();
      worker.once('exit', () => {
        clearTimeout(timer);
        reportLosses();
        callback();
      });
      end();
    },
  });
  // The agent listens too, but only once its config is loaded; without a listener an earlier failure
  // would be an uncaught error in the app. `startAgent` finds that one in `destination.errored`.
  destination.on('error', () => undefined);

  const fail = (reason: string): void => {
    process.off('exit', onExit);
    queue.clear();
    destination.destroy(new Error(`the observatory's worker thread ${reason}`));
  };
  worker.on('message', () => {
    inFlight = false;
    if (!ended) postQueued();
  });
  worker.on('error', (error: unknown) => {
    // After the end, `exit` follows and the outcome in `done` is reported.
    if (!ended) fail(`failed: ${reasonOf(error)}`);
  });
  worker.on('messageerror', (error: unknown) => {
    if (!ended) fail(`sent a message that could not be read: ${reasonOf(error)}`);
  });
  worker.on('exit', (code) => {
    process.off('exit', onExit);
    if (!ended) fail(`exited with code ${String(code)}`);
  });
  // After the listeners: adding a `message` listener makes the worker hold the process again.
  worker.unref();
  process.on('exit', onExit);

  return {
    destination,
    onUncaughtError: (record) => {
      add(encodeNdjsonLine(record));
    },
  };
}
