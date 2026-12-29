# Use it from your own code

`pharn-node-diagnostics serve` covers most cases. Use the library when you want the collector and the dashboard
inside a process of your own, for example to send alerts to a webhook. Every export is in the
[API reference](./API.md).

This is a minimal version of what `serve` does:

```js
// collect.mjs — run as: node --import pharn-node-diagnostics/agent app.mjs | node collect.mjs
import { pipeline } from 'node:stream/promises';
import { createCollector, createNdjsonDecoder } from 'pharn-node-diagnostics/collector';
import { createDashboardServer } from 'pharn-node-diagnostics/dashboard';

const collector = createCollector({ windowMs: 1000, capacity: 300 });
const dashboard = await createDashboardServer({ collector, host: '127.0.0.1', port: 7070 });
process.stderr.write(`pharn-node-diagnostics dashboard on ${dashboard.url}\n`);
const decoder = createNdjsonDecoder({ deopts: true });
await pipeline(process.stdin, decoder, (records) => collector.consume(records));
```

[`examples/express-app`](../examples/express-app) is a complete one. It starts the app, reads its output with an alert
set, serves the dashboard, and shuts both down.

## Lines that are not agent data

Your app may write to the same stdout. Nothing is thrown for a line the collector cannot use. It is counted:

- Text lines are `decoder.invalid`, and lines over `maxLineBytes` (1 MiB by default) are `decoder.oversized`.
- JSON objects that are not agent records, such as the lines of a JSON logger, are `collector.ignored`.

`onSkipped` on `createNdjsonDecoder` and `onIgnored` on `createCollector` show you each one.

With `agentOnly: true`, the decoder skips other JSON objects itself, counts them as `foreign`, and hands each raw line
to `onSkipped` in input order. That is how `serve` copies your app's output. With `deopts: true`, it passes V8's
`--trace-deopt` lines to the collector, which counts them in each window's `deopts`.

## The dashboard's address

`createDashboardServer` follows [the same rules as `serve`](./production.md#who-can-open-the-dashboard): any address
that is not loopback, and any such name in `allowedHosts`, needs a `token` of at least 16 characters.
