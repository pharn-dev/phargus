import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithTrace } from '../agent/context.js';
import { disable, drainSpans, enable } from '../agent/http-tracing.js';
import { startIntake, type Intake } from './fixtures/intake.js';
import { reportError } from './index.js';

// CORE-1134: a pharn.dev reporter called inside a request sends with the same `fetch` as the
// application, so its send is an outgoing request like any other.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'in-trace'].join('-');

let intake: Intake;

beforeEach(async () => {
  // The marks a key and a reporter leave on the process (`pharn-key.ts`, `in-process.ts`).
  Reflect.deleteProperty(globalThis, Symbol.for('pharn-node-diagnostics.pharn.inProcess'));
  intake = await startIntake();
  enable();
  drainSpans();
});

afterEach(async () => {
  disable();
  drainSpans();
  await intake.close();
  Reflect.deleteProperty(globalThis, Symbol.for('pharn-node-diagnostics.pharn.inProcess'));
  Reflect.deleteProperty(globalThis, Symbol.for('pharn-node-diagnostics.pharnKey'));
});

describe('a pharn.dev send inside a trace', () => {
  it('is one client span without a host or path, and its request carries no traceparent', async () => {
    const onError = vi.fn();
    const env = {};
    await runWithTrace(() =>
      reportError(new TypeError('x'), { key: KEY, url: intake.url, env, onError }),
    );
    expect(onError).not.toHaveBeenCalled();
    expect(intake.requests).toHaveLength(1);
    expect(intake.requests[0]?.headers).not.toHaveProperty('traceparent');
    const clients = drainSpans().spans.filter((span) => span.kind === 'client');
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({ name: 'POST', path: '', statusCode: 202 });
    expect(clients[0]).not.toHaveProperty('host');
  });
});
