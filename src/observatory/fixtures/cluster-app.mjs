// Two cluster workers, each on a port of its own. A line on stdin makes the second one crash; the
// end of stdin ends the app.
import cluster from 'node:cluster';
import { fstatSync } from 'node:fs';
import { createServer } from 'node:http';
import { captureError } from 'pharn-node-diagnostics/agent';

if (cluster.isPrimary) {
  // No stdin for the workers: they would inherit the primary's, and on Windows a read pending on it
  // in the primary can keep them from starting.
  cluster.setupPrimary({ stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const workers = ['first', 'second'].map((name) => cluster.fork({ WORKER_NAME: name }));
  process.stdin.on('data', () => workers[1].send('crash'));
  // The crashed worker first: a disconnect sent to it while it is still exiting fails with EPIPE.
  const crashed = new Promise((resolve) => workers[1].once('exit', resolve));
  process.stdin.on('end', () => void crashed.then(() => cluster.disconnect()));
} else {
  console.error(process.env.WORKER_NAME, 'stdin ignored:', fstatSync(0).isCharacterDevice());
  process.on('message', () => {
    setImmediate(() => {
      throw new RangeError('crash');
    });
  });
  const server = createServer((req, res) => {
    if (req.url === '/capture') captureError(new TypeError('captured'));
    res.end('ok');
  });
  // cluster.disconnect() does not close a server that shares no port.
  process.on('disconnect', () => server.close());
  server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, () => {
    console.error(process.env.WORKER_NAME, server.address().port);
  });
}
