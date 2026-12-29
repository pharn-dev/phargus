// A node:cluster app for the pharn link tests: 4 workers, all writing to the stdout they inherit from
// the primary. Worker n (1 to 4) serves 5n requests, sent to itself on a port of its own so that the
// count does not depend on how cluster spreads connections, and catches an error in n of them.
// Workers 1 and 2 run CLUSTER_COMMIT_A, 3 and 4 CLUSTER_COMMIT_B. When the primary gets a message from
// its parent, every worker crashes with an uncaught error and the primary exits 0.
import cluster from 'node:cluster';
import { createServer, get } from 'node:http';
import { captureError } from '../../../dist/esm/agent/index.js';

const { CLUSTER_COMMIT_A, CLUSTER_COMMIT_B, CLUSTER_WORKER } = process.env;

function chargeCard() {
  throw new TypeError('card declined');
}

function crash() {
  throw new RangeError('out of cards');
}

function runPrimary() {
  // Shown only when a run fails: which workers started.
  cluster.on('online', (worker) => console.error(`worker ${String(worker.id)} online`));
  const workers = [1, 2, 3, 4].map((n) =>
    cluster.fork({
      CLUSTER_WORKER: String(n),
      PHARN_NODE_DIAGNOSTICS_COMMIT: n <= 2 ? CLUSTER_COMMIT_A : CLUSTER_COMMIT_B,
    }),
  );
  // Once: with no listener left, the channel does not keep the primary alive, so it exits 0 after its
  // last worker.
  process.once('message', () => {
    for (const worker of workers) worker.send('crash');
  });
}

async function runWorker(n) {
  process.on('message', crash);
  // The agent has started once captureError has somewhere to write.
  while (typeof globalThis[Symbol.for('pharn-node-diagnostics.captureError')] !== 'function') {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  let served = 0;
  const server = createServer((_request, response) => {
    served += 1;
    if (served <= n) {
      try {
        chargeCard();
      } catch (error) {
        captureError(error);
        response.statusCode = 500;
      }
    }
    response.end();
  });
  await new Promise((resolve) => {
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve);
  });
  const { port } = server.address();
  for (let sent = 0; sent < 5 * n; sent += 1) {
    await new Promise((resolve, reject) => {
      get({ host: '127.0.0.1', port, agent: false }, (response) => {
        response.resume();
        response.on('end', resolve);
      }).on('error', reject);
    });
  }
}

if (cluster.isPrimary) {
  runPrimary();
} else {
  await runWorker(Number(CLUSTER_WORKER));
}
