import '@pharn-dev/phargus/agent'; // first, so the agent is running
import { phargusPlugin } from '@pharn-dev/phargus/fastify';
import fastify from 'fastify';

const HOST = '127.0.0.1';
const PREFIX = '[fastify-app] ';

function log(line) {
  process.stderr.write(`${PREFIX}${line}\n`);
}

// No Fastify logger: it writes to stdout, which carries the agent's NDJSON.
const app = fastify({ forceCloseConnections: true });

// Before the routes: reports the errors they throw, and names each request's route.
app.register(phargusPlugin);

app.get('/orders/:id', async (request) => {
  throw new Error(`order ${request.params.id} could not be saved`);
});

app.get('/health', async () => ({ ok: true }));

const raw = process.env.APP_PORT;
const port = raw !== undefined && /^[0-9]{1,5}$/.test(raw) ? Number(raw) : undefined;
if (port === undefined || port > 65535) {
  log('APP_PORT must be an integer from 0 to 65535');
  process.exitCode = 1;
} else {
  const shutdown = () => {
    app.close().catch((err) => {
      log(`close failed: ${String(err)}`);
      process.exitCode = 1;
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  try {
    await app.listen({ host: HOST, port });
    log(`listening on http://${HOST}:${app.server.address().port}`);
  } catch (err) {
    log(`server error: ${String(err)}`);
    process.exitCode = 1;
  }
}
