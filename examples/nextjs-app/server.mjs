import { createServer } from 'node:http';
import { onRequestError, register } from './instrumentation.js';

// A stand-in for the Next.js server, so the recipe in instrumentation.js runs without installing
// Next: it sets NEXT_RUNTIME as Next's Node.js runtime does, calls register() once before serving,
// and when a route handler throws it awaits onRequestError(error, request, context) with arguments
// shaped like Next's, then answers 500.

const HOST = '127.0.0.1';
const PREFIX = '[nextjs-app] ';

function log(line) {
  process.stderr.write(`${PREFIX}${line}\n`);
}

// app/api/boom/[id]/route.js in a Next.js app.
const routes = [
  {
    path: /^\/api\/boom\/[^/]+$/,
    routePath: '/api/boom/[id]',
    GET() {
      throw new Error('payment provider timed out');
    },
  },
];

async function serve(req, res) {
  const { pathname } = new URL(req.url ?? '/', `http://${HOST}`);
  const route = routes.find(({ path }) => path.test(pathname));
  const handler = req.method === 'GET' ? route?.GET : undefined;
  if (handler === undefined) {
    res.writeHead(404).end('not found\n');
    return;
  }
  try {
    const body = await handler(req);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  } catch (error) {
    // Next awaits the hook for a route handler error before it sends the 500.
    await onRequestError(
      error,
      { path: req.url, method: req.method, headers: req.headers },
      { routerKind: 'App Router', routePath: route.routePath, routeType: 'route' },
    );
    res.writeHead(500).end('internal error\n');
  }
}

const raw = process.env.APP_PORT;
const port = raw !== undefined && /^[0-9]{1,5}$/.test(raw) ? Number(raw) : undefined;
if (port === undefined || port > 65535) {
  log('APP_PORT must be an integer from 0 to 65535');
  process.exitCode = 1;
} else {
  process.env.NEXT_RUNTIME = 'nodejs';
  await register();
  const server = createServer((req, res) => {
    serve(req, res).catch((err) => {
      log(`request failed: ${String(err)}`);
      res.destroy();
    });
  });
  server.on('error', (err) => {
    log(`server error: ${err.message}`);
    process.exitCode = 1;
  });
  const shutdown = () => {
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.listen(port, HOST, () => {
    log(`listening on http://${HOST}:${server.address().port}`);
  });
}
