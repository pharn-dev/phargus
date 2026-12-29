// The observatory's worker thread: one per process, from the start until the process ends. All the
// network code of `pharn-node-diagnostics/observatory` runs here, never on the app's event loop.
import { parentPort, workerData } from 'node:worker_threads';
import type { WorkerInput } from '../protocol.js';
import { runObservatory } from '../run.js';

if (parentPort === null) throw new Error('the observatory worker must run in a worker thread');

void runObservatory(parentPort, workerData as WorkerInput, (code) => process.exit(code));
