// Two cluster workers, each on a port of its own. A line on stdin makes the second one crash; the
// end of stdin ends the app.
import cluster from 'node:cluster';
import { createServer } from 'node:http';
import { captureError } from '@pharn-dev/phargus/agent';

if (cluster.isPrimary) {
  const workers = ['first', 'second'].map((name) => cluster.fork({ WORKER_NAME: name }));
  process.stdin.on('data', () => workers[1].send('crash'));
  process.stdin.on('end', () => cluster.disconnect());
} else {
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
