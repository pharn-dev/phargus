import { afterEach, describe, expect, it } from 'vitest';
import { activeOtelTraceId, otelTracerRegistered } from './otel-api.js';

const API_KEY = Symbol.for('opentelemetry.js.api.1');
const SPAN_KEY = Symbol.for('OpenTelemetry Context Key SPAN');
const ID = '0af7651916cd43dd8448eb211c80319c';

const globals = globalThis as { [API_KEY]?: unknown };
const original = Object.getOwnPropertyDescriptor(globalThis, API_KEY);

afterEach(() => {
  delete globals[API_KEY];
  if (original !== undefined) {
    Object.defineProperty(globalThis, API_KEY, original);
  }
});

/** The `context` part of the API with `span` as the active span. */
function contextWith(span: unknown): object {
  return {
    active: () => ({ getValue: (key: symbol) => (key === SPAN_KEY ? span : undefined) }),
  };
}

function spanWith(traceId: unknown): object {
  return { spanContext: () => ({ traceId }) };
}

function fail(): never {
  throw new Error('not OpenTelemetry');
}

describe('otelTracerRegistered', () => {
  it('is false without the API, and while no tracer provider is registered', () => {
    delete globals[API_KEY];
    expect(otelTracerRegistered()).toBe(false);
    for (const api of [
      { version: '1.10.0', diag: {} },
      { version: '1.10.0', context: contextWith(spanWith(ID)) },
      { trace: undefined },
      { trace: null },
      { trace: true },
      null,
      'api',
    ]) {
      globals[API_KEY] = api;
      expect(otelTracerRegistered(), JSON.stringify(api)).toBe(false);
    }
  });

  it('follows a provider that is registered late and removed again', () => {
    const api: { version: string; trace?: object } = { version: '1.10.0' };
    globals[API_KEY] = api;
    expect(otelTracerRegistered()).toBe(false);
    api.trace = {};
    expect(otelTracerRegistered()).toBe(true);
    delete api.trace;
    expect(otelTracerRegistered()).toBe(false);
  });

  it('is false when reading the global throws', () => {
    Object.defineProperty(globalThis, API_KEY, { get: fail, configurable: true });
    expect(otelTracerRegistered()).toBe(false);
    Object.defineProperty(globalThis, API_KEY, {
      value: Object.defineProperty({}, 'trace', { get: fail }),
      configurable: true,
      writable: true,
    });
    expect(otelTracerRegistered()).toBe(false);
  });
});

describe('activeOtelTraceId', () => {
  it('is the active span’s trace id, with or without a tracer provider', () => {
    globals[API_KEY] = { context: contextWith(spanWith(ID)) };
    expect(activeOtelTraceId()).toBe(ID);
    globals[API_KEY] = { trace: {}, context: contextWith(spanWith(ID)) };
    expect(activeOtelTraceId()).toBe(ID);
  });

  it('is undefined when a part is missing or has another shape', () => {
    delete globals[API_KEY];
    expect(activeOtelTraceId()).toBeUndefined();
    for (const [name, api] of Object.entries({
      'null API': null,
      'no context': { version: '1.10.0', diag: {}, trace: {} },
      'null context': { context: null },
      'no active()': { context: {} },
      'active is not a function': { context: { active: 1 } },
      'active() returns nothing': { context: { active: () => undefined } },
      'no getValue()': { context: { active: () => ({}) } },
      'no active span': { context: contextWith(undefined) },
      'null span': { context: contextWith(null) },
      'no spanContext()': { context: contextWith({}) },
      'spanContext is not a function': { context: contextWith({ spanContext: {} }) },
      'spanContext() returns nothing': { context: contextWith({ spanContext: () => undefined }) },
    })) {
      globals[API_KEY] = api;
      expect(activeOtelTraceId(), name).toBeUndefined();
    }
  });

  it('is undefined for an id the collector would not accept', () => {
    for (const id of [
      undefined,
      null,
      42,
      '',
      ID.slice(1),
      `${ID}0`,
      `${ID}\n`,
      ID.toUpperCase(),
      'g'.repeat(32),
      '0'.repeat(32),
    ]) {
      globals[API_KEY] = { context: contextWith(spanWith(id)) };
      expect(activeOtelTraceId(), String(id)).toBeUndefined();
    }
  });

  it('is undefined when a part throws', () => {
    for (const [name, api] of Object.entries({
      context: Object.defineProperty({}, 'context', { get: fail }),
      active: { context: { active: fail } },
      getValue: { context: { active: () => ({ getValue: fail }) } },
      spanContext: { context: contextWith({ spanContext: fail }) },
      traceId: {
        context: contextWith({
          spanContext: () => Object.defineProperty({}, 'traceId', { get: fail }),
        }),
      },
    })) {
      globals[API_KEY] = api;
      expect(activeOtelTraceId(), name).toBeUndefined();
    }
  });
});
