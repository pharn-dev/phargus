# fastify-app example

The `captureError` recipe for Fastify: an `onError` hook that hands the error to the agent, so a
route that throws is recorded as an `error` line with origin `handled` and the trace id of its
request, next to the 500 span.

```js
import { captureError } from '@pharn-dev/phargus/agent';

fastify.addHook('onError', async (request, reply, error) => {
  captureError(error);
});
```

The example does not install Fastify: the repository adds no dependency for examples. `app.mjs` is
a `node:http` app with the hook above, under the same signature, and a few lines that run it the way
Fastify does: after a route handler throws and before the 500 is sent.

## Run it

From the repo root, after `npm run build`:

```bash
APP_PORT=3000 node examples/fastify-app/app.mjs | node dist/esm/cli/bin.js serve
```

Then `curl http://127.0.0.1:3000/orders/42`: it answers 500, and the dashboard lists the error with
origin `handled`. `GET /health` answers 200. The app logs its address to stderr; stdout carries the
agent's NDJSON.

`src/agent/example-error-recipes.integration.test.ts` runs this example and checks that the error
line and the request span share a trace id.
