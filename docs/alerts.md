# Alerts and your own rules

An alert watches one number. A rule is code that looks at many windows at once. Both print a line on stderr
and show up in the dashboard's **Alerts** card, when they start and when they end.

## Alerts

```bash
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --alert 'eventLoop.p99>50ms:3'
```

This one fires when the p99 of the event loop lag is over 50 ms in three windows in a row. Quote the value,
because `>` is a shell redirect. Repeat `--alert` for more alerts.

The form is `<metric><op><threshold>[:<windows>]`:

- **`<metric>`** is a window field, such as `eventLoop.p99`, `eventLoop.max`, `memory.rssLast`, `gc.maxPause`
  or `backpressure.maxStall`. An unknown name prints the full list.
- **`<op>`** is `>` or `>=`.
- **`<threshold>`** is an integer with a unit: `ms` or `s` for times, `MiB` or `GiB` for memory. Without a unit
  it is in nanoseconds, bytes or a count.
- **`:<windows>`** is how many windows in a row it takes. The default is 1.

You can try an alert on a recorded file:

```bash
npx pharn-node-diagnostics serve --alert 'memory.rssLast>=512MiB' capture.ndjson
```

A mistake in the value, or the same alert twice, exits with code 2.

To send alerts to a file or a webhook, [use the collector from your own code](./API.md#pharn-node-diagnosticscollector).

## Rules

Rules run in a sandbox, `isolated-vm`. It is optional, so install it too:

```bash
npm install pharn-node-diagnostics isolated-vm
node --import pharn-node-diagnostics/agent app.mjs | npx pharn-node-diagnostics serve --rules lag.json --rules slow.js
```

**A `.json` file sets up the rules that come with the package:** `pharn-node-diagnostics/event-loop-lag`,
`pharn-node-diagnostics/heap-growth` and `pharn-node-diagnostics/gc-pause-share`
([their parameters](./API.md#bundled-rules)).

```json
{ "pharn-node-diagnostics/event-loop-lag": { "thresholdNs": 50000000, "windows": 3 } }
```

**A `.js` file is one rule of your own**, named after the file. It is the body of a function that receives
`windows` and returns `[{ windowStart, message }]` ([how to write one](./API.md#writing-a-rule)).

- A rule sees up to the newest 300 windows, each time a window closes.
- A rule that throws or runs over 1 second is reported once. After 3 failures in a row it is off until a restart.
- A file that cannot be used, or a missing `isolated-vm`, exits with code 2 before anything is served.
- Replaying a file of more than 300 windows can miss incidents, because the input can outrun the rules. The
  windows no rule saw are counted in `collector.ruleSkippedWindows`.

[What the sandbox does not protect against](./LIMITS.md#4-security-limits) is on the
limits page.
