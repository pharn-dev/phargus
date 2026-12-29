// What the agent reads from an OpenTelemetry SDK in the same process (CORE-1133). The OpenTelemetry
// API package registers its parts on globalThis, so the agent finds them there and imports nothing.
// Both functions read the global on every call, because an SDK can start after the agent. They run
// once per error, per `currentTraceId()` call, per tick and per request the app sends inside a trace,
// never per request it receives.

/** Where `@opentelemetry/api` 1.x registers: `trace`, `context` and others are set on this object. */
const API_KEY = Symbol.for('opentelemetry.js.api.1');

/** The key of the active span in an OpenTelemetry context. */
const SPAN_KEY = Symbol.for('OpenTelemetry Context Key SPAN');

/** A valid W3C trace id: what the collector accepts, and what the API gives a real span. */
const TRACE_ID = /^(?!0{32})[0-9a-f]{32}$/;

type OtelContext = { getValue?: (key: symbol) => unknown };
type OtelApi = { trace?: unknown; context?: { active?: () => OtelContext | undefined } };
type OtelSpan = { spanContext?: () => { traceId?: unknown } | undefined };

function otelApi(): OtelApi | undefined {
  return (globalThis as { [API_KEY]?: OtelApi })[API_KEY];
}

/** Whether a tracer provider is registered. The API sets `trace` only when one is. */
export function otelTracerRegistered(): boolean {
  try {
    const trace = otelApi()?.trace;
    return typeof trace === 'object' && trace !== null;
  } catch {
    // Another library's object: a failure means no OpenTelemetry, so Pharn Node Diagnostics keeps its own spans.
    return false;
  }
}

/** The trace id of the active OpenTelemetry span, or undefined without a valid one. */
export function activeOtelTraceId(): string | undefined {
  try {
    const span = otelApi()?.context?.active?.()?.getValue?.(SPAN_KEY) as OtelSpan | undefined;
    const traceId = span?.spanContext?.()?.traceId;
    return typeof traceId === 'string' && TRACE_ID.test(traceId) ? traceId : undefined;
  } catch {
    // Another library's objects: a failure means no OpenTelemetry, so Pharn Node Diagnostics' own id is used.
    return undefined;
  }
}
