// A server that fails every request the way Next.js does: it catches the error, calls the app's
// `onRequestError` with the error, the request and the route's context, then answers 500.
// GET /close stops the observatory, then answers 200.
import { createServer } from 'node:http';
import { close } from 'pharn-node-diagnostics/observatory';
import { reportNextError } from 'pharn-node-diagnostics/pharn';

const server = createServer((req, res) => {
  if (req.url === '/close') {
    void close().then(() => res.end());
    return;
  }
  try {
    throw new RangeError('cannot render the page');
  } catch (error) {
    reportNextError(
      error,
      { path: req.url, method: req.method, headers: req.headers },
      { routerKind: 'App Router', routePath: '/blog/[slug]', routeType: 'render' },
    );
    res.writeHead(500).end();
  }
});
server.listen(0, '127.0.0.1', () => {
  console.error('port', server.address().port);
});
process.stdin.on('end', () => server.close());
process.stdin.resume();
