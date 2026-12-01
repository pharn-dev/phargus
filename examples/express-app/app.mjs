import { captureError } from '@pharn-dev/phargus/agent';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';

// The monitored app. The agent (loaded by the import above) writes NDJSON to this process's stdout.
// The app may log to stdout as well: the parent (index.mjs) reads that stream with a decoder and a
// collector that skip, and count, every line that is not agent data.

const HOST = '127.0.0.1';
const SLOW_BLOCK_MS = 200;
const PREFIX = '[express-app:app] ';

function describe(err) {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

function logError(line) {
  process.stderr.write(`${PREFIX}${line}\n`);
}

// Block the event loop with bounded integer work, so the agent sees event loop lag.
function blockEventLoop(ms) {
  const end = performance.now() + ms;
  let acc = 0;
  while (performance.now() < end) {
    for (let i = 0; i < 10_000; i += 1) {
      acc = (acc + i * 31) % 1_000_003;
    }
  }
  return acc;
}

function text(res, status, body) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

function handle(req, res) {
  const { pathname } = new URL(req.url ?? '/', `http://${HOST}`);
  if (req.method === 'GET' && pathname === '/fast') {
    text(res, 200, 'fast\n');
  } else if (req.method === 'GET' && pathname === '/slow') {
    blockEventLoop(SLOW_BLOCK_MS);
    text(res, 200, 'slow\n');
  } else if (req.method === 'GET' && pathname === '/error') {
    throw new Error('order 42 could not be saved');
  } else {
    text(res, 404, 'not found\n');
  }
}

// The captureError recipe for Express, verbatim: an error middleware (four arguments, registered
// last with `app.use(reportErrors)`) that hands the error to the agent and passes it on.
function reportErrors(err, req, res, next) {
  captureError(err);
  next(err);
}

// What Express does after the last error middleware calls next(err): answer 500, or end a response
// that has already started. `err` is the value `next(err)` passes on; the response does not
// include it.
function finalHandler(res) {
  return (err) => {
    void err;
    if (!res.headersSent) {
      text(res, 500, 'internal error\n');
    } else {
      res.destroy();
    }
  };
}

function parsePort(value) {
  if (value === undefined || !/^[0-9]{1,5}$/.test(value)) return undefined;
  const port = Number(value);
  return port <= 65535 ? port : undefined;
}

const port = parsePort(process.env.APP_PORT);
if (port === undefined) {
  logError('APP_PORT must be an integer from 0 to 65535');
  process.exitCode = 1;
} else {
  const server = createServer((req, res) => {
    // Express runs the error middleware when a route handler throws; this app does the same.
    try {
      handle(req, res);
    } catch (err) {
      reportErrors(err, req, res, finalHandler(res));
    }
  });

  server.on('clientError', (err, socket) => {
    logError(`client error: ${err.message}`);
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close((err) => {
      if (err !== undefined && err.code !== 'ERR_SERVER_NOT_RUNNING') {
        logError(`close failed: ${describe(err)}`);
        process.exitCode = 1;
      }
    });
    server.closeAllConnections();
    if (process.connected) process.disconnect();
  };

  server.on('error', (err) => {
    logError(`server error: ${describe(err)}`);
    process.exitCode = 1;
    shutdown();
  });

  process.on('message', (message) => {
    if (message !== null && typeof message === 'object' && message.type === 'shutdown') {
      shutdown();
    }
  });
  process.on('disconnect', shutdown);
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  if (!shuttingDown) {
    server.listen(port, HOST, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        logError('server has no TCP address');
        process.exitCode = 1;
        shutdown();
        return;
      }
      if (typeof process.send !== 'function') {
        // Started on its own, e.g. `node app.mjs | phargus serve`: no parent to tell, so say where
        // it listens on stderr (stdout carries the agent's NDJSON) and keep serving.
        logError(`listening on http://${HOST}:${address.port}`);
        return;
      }
      console.log(`express-app: listening on http://${HOST}:${address.port}`);
      process.send({ type: 'listening', port: address.port }, (err) => {
        if (err !== null) {
          logError(`could not report the port: ${err.message}`);
          process.exitCode = 1;
          shutdown();
        }
      });
    });
  }
}
