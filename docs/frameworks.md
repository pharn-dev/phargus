# Errors and frameworks

## Errors that end the process

Nothing to set up. An uncaught exception, an unhandled rejection or an error that ends a worker thread is
written before the process exits, with the trace id of the request in progress. Your process exits, or keeps
running, as it would without the agent.

The error's message is left out, because it can hold user data. `PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1`
adds it.

## Errors your framework answers with a 500

Your framework catches these, so the agent sees only the 500. One line in your app adds the error behind it.
It also adds the route's pattern, such as `/users/:id`.

### Express

```js
import 'pharn-node-diagnostics/agent'; // first, so the agent is running
import { errorMiddleware, requestMiddleware } from 'pharn-node-diagnostics/express';

app.use(requestMiddleware); // before your routes
// ... your routes
app.use(errorMiddleware); // after your routes
```

The pattern leaves out the path a router is mounted on. [Reference](./API.md#pharn-node-diagnosticsexpress).

### Fastify

```js
import 'pharn-node-diagnostics/agent'; // first, so the agent is running
import { pharnNodeDiagnosticsPlugin } from 'pharn-node-diagnostics/fastify';

app.register(pharnNodeDiagnosticsPlugin); // before your hooks, routes and other plugins
```

The pattern includes a plugin's prefix. [Reference](./API.md#pharn-node-diagnosticsfastify).

### Hono

On Node.js with `@hono/node-server`:

```js
import 'pharn-node-diagnostics/agent'; // first, so the agent is running
import { routePath } from 'hono/route';
import { errorHandler } from 'pharn-node-diagnostics/hono';

app.onError(errorHandler(routePath));
```

Only requests that fail get the pattern. [Reference](./API.md#pharn-node-diagnosticshono).

### NestJS

On the Express or the Fastify adapter, wrap the exception filter that answers:

```js
import { BaseExceptionFilter } from '@nestjs/core';
import { exceptionFilter } from 'pharn-node-diagnostics/nestjs';

app.useGlobalFilters(exceptionFilter(new BaseExceptionFilter(app.getHttpAdapter())));
```

Put it before your other global filters, and wrap your own filters too: Nest runs only one filter per
exception. Only requests that fail get the pattern. [Reference](./API.md#pharn-node-diagnosticsnestjs).

### Next.js

For Next.js 15 and later, call `reportNextError(error, request, context)` from
`pharn-node-diagnostics/nextjs` in `onRequestError`, in `instrumentation.ts`.
[The recipe](./API.md#pharn-node-diagnosticsnextjs) is in the reference.

The app must run as a long-lived server. On a serverless function
[nothing reads the agent's output](./LIMITS.md#6-serverless-platforms).

### Anything else

Call `captureError(error)` from `pharn-node-diagnostics/agent` where you catch the error.
[Recipes](./API.md#reporting-handled-errors-captureerror).

## What gets reported

- The integrations leave out errors with a status from 400 to 499, such as a failed validation.
- At most 10 handled errors a second are written. The rest are counted.
- `captureError` takes any value, never throws, and does nothing while the agent is not running.

Runnable apps are in [`examples/`](../examples/).
