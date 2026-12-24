// A loopback stand-in for pharn.dev's intake, so the `observatory` variant sends nothing off the
// machine, and the service the `outbound` workload calls. It runs in the harness, not in the measured
// target. Node core only.
import http from 'node:http';

/** Answers every request 202 and counts it. */
export async function startIntake() {
  let requests = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests += 1;
      res.writeHead(202).end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/api/v1/errors`,
    requests: () => requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
