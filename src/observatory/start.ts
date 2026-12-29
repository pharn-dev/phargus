import { isMainThread } from 'node:worker_threads';
import { claimAgent, startAgent } from '../agent/auto-start.js';
import { markObservatoryRuns } from '../shared/observatory-mark.js';
import { reasonOf, report } from './report.js';
import { readSettings } from './settings.js';
import { openWorkerOutput } from './worker-output.js';

// On globalThis, so a copy of this module loaded through the other format (`require` next to an
// `import`) finds the observatory the first copy started. A worker thread has its own, unset.
const OBSERVATORY_KEY = Symbol.for('pharn-node-diagnostics.observatory');

type ObservatoryGlobal = { [OBSERVATORY_KEY]?: { close: () => Promise<void> } };

/**
 * Stop the observatory: send the errors and request counts seen so far, end its worker thread, and
 * resolve, after about 5 seconds at most. Nothing is recorded afterwards. For an app that shuts down
 * in an asynchronous handler; an app that just exits needs no call. Never rejects, and does nothing
 * when the observatory is not running.
 */
export function close(): Promise<void> {
  return (globalThis as ObservatoryGlobal)[OBSERVATORY_KEY]?.close() ?? Promise.resolve();
}

/**
 * Start the agent with the collector and the pharn.dev exporter in a worker thread of this process,
 * when `PHARN_NODE_DIAGNOSTICS_PHARN_KEY` is set. Once per process, on the main thread only: the app's own worker
 * threads run a preload too. Never throws and never writes to stdout.
 */
export function startObservatory(): void {
  try {
    const g = globalThis as ObservatoryGlobal;
    if (!isMainThread || g[OBSERVATORY_KEY] !== undefined) return;
    const observatory = { close: (): Promise<void> => Promise.resolve() };
    g[OBSERVATORY_KEY] = observatory;
    // Claimed before the key is read: without one, an `pharn-node-diagnostics/agent` import elsewhere in
    // the app must not start writing to stdout.
    if (!claimAgent()) {
      report(
        'warning: pharn-node-diagnostics/agent was loaded first, so pharn-node-diagnostics/observatory does nothing; load only the observatory entry',
      );
      return;
    }
    const settings = readSettings(process.env, process.cwd(), report);
    if (settings === undefined) return;
    const stop = startAgent(() => openWorkerOutput(settings, report));
    if (stop === undefined) return;
    markObservatoryRuns();
    // A failed output has turned the agent off, which it reported.
    observatory.close = () => stop().catch(() => undefined);
  } catch (error) {
    report(`the observatory did not start: ${reasonOf(error)}`);
  }
}
