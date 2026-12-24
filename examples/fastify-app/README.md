# fastify-app example

A Fastify app with `phargusPlugin` from `@pharn-dev/phargus/fastify`: a route that throws is recorded
as an `error` line with origin `handled` and the trace id of its request, next to the 500 span, and
both carry the route's template.

```js
import '@pharn-dev/phargus/agent'; // first, so the agent is running
import { phargusPlugin } from '@pharn-dev/phargus/fastify';
import fastify from 'fastify';

const app = fastify();
app.register(phargusPlugin); // before your hooks, routes and other plugins
```

The example has no `package.json` of its own: Fastify is a dev dependency of this repository. What the
plugin records is in [`docs/API.md`](../../docs/API.md#pharn-devphargusfastify).

## Run it

From the repo root, after `npm install` and `npm run build`:

```bash
APP_PORT=3000 node examples/fastify-app/app.mjs | node dist/esm/cli/bin.js serve
```

Then `curl http://127.0.0.1:3000/orders/42`: it answers 500, and the dashboard lists the error with
origin `handled`. In the agent's output, the error and the request's span carry
`route: "/orders/:id"`. `GET /health` answers 200. The app logs its address to stderr; stdout carries
the agent's NDJSON.

`src/agent/example-error-recipes.integration.test.ts` runs this example and checks that the error
line and the request span share a trace id and the route.
