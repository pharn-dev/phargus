// Starts two worker threads of its own, which run the same preloads, and says whether Pharn Node Diagnostics
// started in them. Ends when stdin does.
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const started = ['pharn-node-diagnostics.observatory', 'pharn-node-diagnostics.agent'].filter(
  (name) => Object.hasOwn(globalThis, Symbol.for(name)),
);
if (isMainThread) {
  const threads = [1, 2].map(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker(fileURLToPath(import.meta.url));
        worker.once('message', resolve).once('error', reject);
      }),
  );
  console.error('started', JSON.stringify({ main: started, threads: await Promise.all(threads) }));
  process.stdin.resume();
} else {
  parentPort.postMessage(started);
}
