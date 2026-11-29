import { captureError } from '@pharn-dev/phargus/agent';
import { createServer } from 'node:http';

// The captureError recipe for Fastify, without Fastify: the hook below has the exact signature of a
// Fastify `onError` hook, and the server around it runs it the way Fastify does, when a route
// handler throws and before the 500 is sent. In a Fastify app the recipe is:
//
//   fastify.addHook('onError', async (request, reply, error) => {
//     captureError(error);
//   });

const HOST = '127.0.0.1';
const PREFIX = '[fastify-app] ';

function log(line) {
  process.stderr.write(`${PREFIX}${line}\n`);
}

// The recipe's hook.
async function onError(request, reply, error) {
  captureError(error);
}

const hooks = { onError: [onError] };

const routes = {
  'GET /orders/42': () => {
    throw new Error('order 42 could not be saved');
  },
  'GET /health': () => ({ ok: true }),
};

function send(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

// A sliver of Fastify's request lifecycle: run the route, and on a throw run every onError hook
// with (request, reply, error), then answer 500 the way Fastify's default error handler does.
async function lifecycle(req, res) {
  const { pathname } = new URL(req.url ?? '/', `http://${HOST}`);
  const route = routes[`${req.method} ${pathname}`];
  const request = { method: req.method, url: req.url, raw: req };
  const reply = { raw: res, statusCode: 500 };
  if (route === undefined) {
    send(res, 404, { statusCode: 404, error: 'Not Found' });
    return;
  }
  try {
    send(res, 200, await route(request, reply));
  } catch (error) {
    for (const hook of hooks.onError) {
      try {
        await hook(request, reply, error);
      } catch (hookError) {
        log(`onError hook failed: ${String(hookError)}`);
      }
    }
    send(res, 500, { statusCode: 500, error: 'Internal Server Error' });
  }
}

const raw = process.env.APP_PORT;
const port = raw !== undefined && /^[0-9]{1,5}$/.test(raw) ? Number(raw) : undefined;
if (port === undefined || port > 65535) {
  log('APP_PORT must be an integer from 0 to 65535');
  process.exitCode = 1;
} else {
  const server = createServer((req, res) => {
    lifecycle(req, res).catch((err) => {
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
