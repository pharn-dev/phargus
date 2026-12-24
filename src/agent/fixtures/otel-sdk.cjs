// An OpenTelemetry SDK for a test's child process, loaded with `--require` (CORE-1133). It traces
// incoming requests only and sends nothing: its one span processor appends `{ path, traceId }` of each
// span to the file TEST_SPANS_FILE names. That happens when the span starts, so a request that crashes
// the process is in the file too.
'use strict';

const { appendFileSync } = require('node:fs');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { NodeSDK } = require('@opentelemetry/sdk-node');

const spansFile = process.env.TEST_SPANS_FILE;

const recorder = {
  onStart(span) {
    if (spansFile === undefined) return;
    const line = { path: span.attributes['url.path'], traceId: span.spanContext().traceId };
    appendFileSync(spansFile, `${JSON.stringify(line)}\n`);
  },
  onEnd() {},
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

new NodeSDK({
  autoDetectResources: false,
  metricReaders: [],
  logRecordProcessors: [],
  spanProcessors: [recorder],
  instrumentations: [
    // The tests send their requests from the same process. An outgoing span would add a `traceparent`,
    // and then both tracers would use its trace id without any help.
    new HttpInstrumentation({ disableOutgoingRequestInstrumentation: true }),
  ],
}).start();

// The instrumentation patches the module when it is loaded: do it before the app creates a server.
require('node:http');
