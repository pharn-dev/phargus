import { afterEach, describe, expect, it } from 'vitest';
import { createHandledErrorRecorder } from './capture-error.js';
import { currentTraceId, runInTrace, runWithTrace, traceIdOf, type TraceStore } from './context.js';
import type { ErrorRecord } from './error-record.js';

// CORE-1133: which trace id is reported while an OpenTelemetry span is active.

const API_KEY = Symbol.for('opentelemetry.js.api.1');
const OTEL_ID = '0af7651916cd43dd8448eb211c80319c';
const OWN_ID = 'a'.repeat(32);
const OTHER_ID = 'b'.repeat(32);

const globals = globalThis as { [API_KEY]?: unknown };
const original = Object.getOwnPropertyDescriptor(globalThis, API_KEY);

afterEach(() => {
  delete globals[API_KEY];
  if (original !== undefined) {
    Object.defineProperty(globalThis, API_KEY, original);
  }
});

function activateOtelSpan(traceId: string): void {
  const span = { spanContext: () => ({ traceId }) };
  globals[API_KEY] = { trace: {}, context: { active: () => ({ getValue: () => span }) } };
}

function trace(traceId: string): TraceStore {
  return { traceId, route: undefined };
}

describe('the reported trace id beside OpenTelemetry', () => {
  it('is the active OpenTelemetry span’s, inside runWithTrace too', () => {
    activateOtelSpan(OTEL_ID);
    expect(runInTrace(trace(OWN_ID), currentTraceId)).toBe(OTEL_ID);
    expect(runWithTrace(currentTraceId)).toBe(OTEL_ID);
  });

  it('is Pharn Node Diagnostics’s own without a valid active span', () => {
    expect(runInTrace(trace(OWN_ID), currentTraceId)).toBe(OWN_ID);
    activateOtelSpan('0'.repeat(32));
    expect(runInTrace(trace(OWN_ID), currentTraceId)).toBe(OWN_ID);
    expect(currentTraceId()).toBeUndefined();
  });

  it('is the active span’s outside any Pharn Node Diagnostics trace', () => {
    activateOtelSpan(OTEL_ID);
    expect(currentTraceId()).toBe(OTEL_ID);
    // A request whose listener lost Pharn Node Diagnostics' context and kept OpenTelemetry's.
    expect(traceIdOf(trace(OWN_ID))).toBe(OTEL_ID);
  });

  it('is another request’s own id when its error is reported from this one', () => {
    activateOtelSpan(OTEL_ID);
    const other = trace(OTHER_ID);
    const lines: ErrorRecord[] = [];
    const recorder = createHandledErrorRecorder({
      write: (record) => lines.push(record),
      includeMessage: false,
    });
    runInTrace(trace(OWN_ID), () => {
      recorder.record(new Error('theirs'), other);
      recorder.record(new Error('ours'));
    });
    expect(lines.map((line) => line.traceId)).toEqual([OTHER_ID, OTEL_ID]);
    expect(other.traceId).toBe(OTHER_ID);
  });

  it('stays on the trace, so its span is written with the id its error had', () => {
    const store = trace(OWN_ID);
    activateOtelSpan(OTEL_ID);
    expect(runInTrace(store, currentTraceId)).toBe(OTEL_ID);
    expect(store.traceId).toBe(OTEL_ID);
    delete globals[API_KEY];
    expect(runInTrace(store, currentTraceId)).toBe(OTEL_ID);
  });
});
