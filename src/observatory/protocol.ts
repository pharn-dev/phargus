// What the app's main thread and the observatory's worker thread say to each other.
import type { ObservatorySettings } from './settings.js';

/** The worker's `workerData`. `done` holds one of the values below, in shared memory. */
export type WorkerInput = { settings: ObservatorySettings; done: Int32Array<SharedArrayBuffer> };

/** To the worker: whole NDJSON lines, or the end, after which nothing follows. */
export type ToWorker = { lines: string } | { end: true };

/** From the worker, once it has taken the lines: the next ones may be posted. */
export const TAKEN = 'taken';

/** `done` until the worker has handled the end message. */
export const PENDING = 0;
/** `done` when everything left at the end was accepted by the intake, or nothing was left. */
export const SENT = 1;
/** `done` when something left at the end was not. */
export const NOT_SENT = 2;
