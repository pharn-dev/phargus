import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HANDLED_ERRORS_PER_SECOND,
  captureError,
  captureRequestError,
  capturesErrors,
  createHandledErrorRecorder,
  setCaptureErrorSink,
} from './capture-error.js';
import { currentTraceId, runInTrace, runWithTrace, type TraceStore } from './context.js';
import type { ErrorRecord } from './error-record.js';

function circular(): Record<string, unknown> {
  const value: Record<string, unknown> = { name: 'loop' };
  value['self'] = value;
  return value;
}

/** A proxy whose every trap throws, so any read of it would throw into the caller. */
function hostile(): object {
  const fail = (): never => {
    throw new Error('trap');
  };
  return new Proxy(
    {},
    { get: fail, getPrototypeOf: fail, has: fail, ownKeys: fail, getOwnPropertyDescriptor: fail },
  );
}

function recorderWithClock(start = 0): {
  written: ErrorRecord[];
  clock: { now: number };
  recorder: ReturnType<typeof createHandledErrorRecorder>;
} {
  const written: ErrorRecord[] = [];
  const clock = { now: start };
  const recorder = createHandledErrorRecorder({
    write: (record) => {
      written.push(record);
    },
    includeMessage: false,
    now: () => clock.now,
  });
  return { written, clock, recorder };
}

afterEach(() => {
  setCaptureErrorSink(undefined);
});

describe('captureError', () => {
  it('AC-2: captureError(undefined), captureError("text") and captureError(circularObject) do not throw, with or without a running agent', () => {
    const values: unknown[] = [undefined, 'text', circular(), null, 42, hostile()];
    for (const value of values) {
      expect(captureError(value) === undefined).toBe(true);
    }
    const { written, recorder } = recorderWithClock();
    setCaptureErrorSink((error) => {
      recorder.record(error);
    });
    for (const value of values) {
      expect(captureError(value) === undefined).toBe(true);
    }
    expect(written.map((record) => record.class)).toEqual([
      'undefined',
      'string',
      'Object',
      'null',
      'number',
      'Object',
    ]);
    expect(written.every((record) => record.origin === 'handled')).toBe(true);
    expect(written.every((record) => record.frames.length === 0)).toBe(true);
  });

  it('a sink that throws never reaches the caller', () => {
    setCaptureErrorSink(() => {
      throw new Error('sink failed');
    });
    expect(captureError(new Error('x')) === undefined).toBe(true);
  });

  it('without an agent there is no sink, so nothing is recorded', () => {
    const { written, recorder } = recorderWithClock();
    captureError(new Error('before'));
    setCaptureErrorSink((error) => {
      recorder.record(error);
    });
    expect(capturesErrors()).toBe(true);
    setCaptureErrorSink(undefined);
    expect(capturesErrors()).toBe(false);
    captureError(new Error('after'));
    expect(written).toEqual([]);
  });

  it('an error captured inside a trace carries that trace id; one outside carries none', () => {
    const { written, recorder } = recorderWithClock();
    let traceId: string | undefined;
    runWithTrace(() => {
      traceId = currentTraceId();
      recorder.record(new TypeError('in a request'));
    });
    recorder.record(new RangeError('outside'));
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(written[0]).toMatchObject({ origin: 'handled', class: 'TypeError', traceId });
    expect(written[1]?.class).toBe('RangeError');
    expect(written[1]).not.toHaveProperty('traceId');
    expect(written[0]?.frames[0]?.file).toContain('capture-error.test.ts');
  });

  it('AC-3: 100,000 calls in one window write at most the cap and count the rest as dropped', () => {
    const { written, clock, recorder } = recorderWithClock(5_000);
    const error = new Error('hot loop');
    for (let i = 0; i < 100_000; i += 1) {
      recorder.record(error);
    }
    expect(written).toHaveLength(HANDLED_ERRORS_PER_SECOND);
    expect(recorder.dropped).toBe(100_000 - HANDLED_ERRORS_PER_SECOND);

    // The next window writes again; the drop count is cumulative.
    clock.now += 1_000;
    recorder.record(error);
    expect(written).toHaveLength(HANDLED_ERRORS_PER_SECOND + 1);
    expect(recorder.dropped).toBe(100_000 - HANDLED_ERRORS_PER_SECOND);
  });

  it('the cap applies per one-second window from the first call in it', () => {
    const { written, clock, recorder } = recorderWithClock();
    for (let i = 0; i < HANDLED_ERRORS_PER_SECOND; i += 1) {
      recorder.record('x');
    }
    clock.now += 999;
    recorder.record('x');
    expect(written).toHaveLength(HANDLED_ERRORS_PER_SECOND);
    expect(recorder.dropped).toBe(1);
    clock.now += 1;
    recorder.record('x');
    expect(written).toHaveLength(HANDLED_ERRORS_PER_SECOND + 1);
  });

  it('the same error object twice in one request is one line, and the second call is not a drop', async () => {
    const { written, recorder } = recorderWithClock();
    const error = new Error('once');
    await runWithTrace(async () => {
      recorder.record(error);
      await Promise.resolve();
      recorder.record(error);
      // Another object is another error, even with the same class and message.
      recorder.record(new Error('once'));
    });
    expect(written).toHaveLength(2);
    expect(recorder.dropped).toBe(0);
  });

  it('an error object dropped by the cap is counted once, not once per repeat', () => {
    const { written, recorder } = recorderWithClock();
    for (let i = 0; i < HANDLED_ERRORS_PER_SECOND; i += 1) {
      recorder.record('x');
    }
    runWithTrace(() => {
      const error = new Error('over the cap');
      recorder.record(error);
      recorder.record(error);
    });
    expect(written).toHaveLength(HANDLED_ERRORS_PER_SECOND);
    expect(recorder.dropped).toBe(1);
  });

  it('the same error object in two requests is two lines, even when both continue one trace id', () => {
    const { written, recorder } = recorderWithClock();
    const shared = new Error('singleton');
    const traceId = 'c'.repeat(32);
    for (let i = 0; i < 2; i += 1) {
      runInTrace({ traceId, route: undefined }, () => {
        recorder.record(shared);
      });
    }
    expect(written.map((record) => record.traceId)).toEqual([traceId, traceId]);
  });

  it('one error object shared by two requests in progress is one line in each, whatever the order', () => {
    const { written, recorder } = recorderWithClock();
    const shared = new Error('cached rejection');
    const a: TraceStore = { traceId: 'a'.repeat(32), route: undefined };
    const b: TraceStore = { traceId: 'b'.repeat(32), route: undefined };
    for (const trace of [a, b, a, b]) {
      runInTrace(trace, () => {
        recorder.record(shared);
      });
    }
    expect(written.map((record) => record.traceId)).toEqual([a.traceId, b.traceId]);
    expect(recorder.dropped).toBe(0);
  });

  it('a thrown function is written once in one request, like an object', () => {
    const { written, recorder } = recorderWithClock();
    const thrown = (): void => {};
    runWithTrace(() => {
      recorder.record(thrown);
      recorder.record(thrown);
    });
    expect(written).toHaveLength(1);
    expect(recorder.dropped).toBe(0);
  });

  it("record(error, trace) uses that trace's id, route and repeats, not the current trace's", () => {
    const { written, recorder } = recorderWithClock();
    const error = new Error('late');
    const own: TraceStore = { traceId: 'a'.repeat(32), route: () => '/victim/:name' };
    const other: TraceStore = { traceId: 'b'.repeat(32), route: () => '/opener/:id' };
    runInTrace(other, () => {
      recorder.record(error, own);
      recorder.record(error, own);
    });
    runInTrace(own, () => {
      recorder.record(error);
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ traceId: own.traceId, route: '/victim/:name' });
    runInTrace(other, () => {
      recorder.record(error);
    });
    expect(written[1]).toMatchObject({ traceId: other.traceId, route: '/opener/:id' });
  });

  it('outside a request, and for a thrown primitive, every call is written', () => {
    const { written, recorder } = recorderWithClock();
    const error = new Error('no trace');
    recorder.record(error);
    recorder.record(error);
    runWithTrace(() => {
      recorder.record('text');
      recorder.record('text');
    });
    expect(written).toHaveLength(4);
    expect(recorder.dropped).toBe(0);
  });

  it('the line carries the route recorded in the current trace, and no route key without one', () => {
    const { written, recorder } = recorderWithClock();
    runWithTrace(() => {
      recorder.record(new Error('before the route'));
    });
    runInTrace({ traceId: 'a'.repeat(32), route: () => '/users/:id' }, () => {
      recorder.record(new Error('after it'));
    });
    recorder.record(new Error('outside'));
    expect(written[0]).not.toHaveProperty('route');
    expect(written[1]?.route).toBe('/users/:id');
    expect(written[2]).not.toHaveProperty('route');
  });

  it('carries the message only when error messages are on', () => {
    const written: ErrorRecord[] = [];
    const recorder = createHandledErrorRecorder({
      write: (record) => {
        written.push(record);
      },
      includeMessage: true,
    });
    recorder.record(new Error('shown'));
    expect(written[0]?.message).toBe('shown');
    const { written: quiet, recorder: quietRecorder } = recorderWithClock();
    quietRecorder.record(new Error('hidden'));
    expect(quiet[0]).not.toHaveProperty('message');
  });
});

describe('captureRequestError', () => {
  it('hands the error and its request to the sink; captureError hands no request', () => {
    const calls: unknown[][] = [];
    setCaptureErrorSink((error, request) => {
      calls.push([error, request]);
    });
    const error = new Error('x');
    const request = {};
    captureRequestError(error, request);
    captureError(error);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[0]).toBe(error);
    expect(calls[0]?.[1]).toBe(request);
    expect(calls[1]).toEqual([error, undefined]);
  });

  it('works with the one-argument sink of an older agent', () => {
    const { written, recorder } = recorderWithClock();
    setCaptureErrorSink((error) => {
      recorder.record(error);
    });
    captureRequestError(new TypeError('x'), {});
    expect(written.map((record) => record.class)).toEqual(['TypeError']);
  });

  it('never throws, without a sink or with one that throws', () => {
    expect(captureRequestError(new Error('x'), {}) === undefined).toBe(true);
    setCaptureErrorSink(() => {
      throw new Error('sink failed');
    });
    expect(captureRequestError(new Error('x'), {}) === undefined).toBe(true);
  });

  describe('leaves out an error whose statusCode or status is an integer from 400 to 499', () => {
    /** The errors the sink was given. */
    let passed: unknown[] = [];

    beforeEach(() => {
      passed = [];
      setCaptureErrorSink((error) => {
        passed.push(error);
      });
    });

    const withFields = (fields: object): Error => Object.assign(new Error('x'), fields);

    for (const fields of [
      { statusCode: 400 },
      { statusCode: 404 },
      { statusCode: 499 },
      { status: 400 },
      { status: 404 },
      { statusCode: 500, status: 404 },
    ]) {
      it(`${JSON.stringify(fields)}: left out, and captureError still reports it`, () => {
        const error = withFields(fields);
        captureRequestError(error, {});
        expect(passed.length).toBe(0);
        captureError(error);
        expect(passed.length).toBe(1);
      });
    }

    const throwingGetter = Object.defineProperty(new Error('x'), 'statusCode', {
      get: () => {
        throw new Error('getter');
      },
    });
    const reported: [string, unknown][] = [
      ['no status', new Error('x')],
      ['statusCode 399', withFields({ statusCode: 399 })],
      ['statusCode 500', withFields({ statusCode: 500 })],
      ['status 503', withFields({ status: 503 })],
      ["statusCode '404'", withFields({ statusCode: '404' })],
      ['statusCode 404.5', withFields({ statusCode: 404.5 })],
      ['statusCode NaN', withFields({ statusCode: Number.NaN })],
      ['a statusCode getter that throws', throwingGetter],
      ['a Proxy whose traps throw', hostile()],
      ['a thrown string', 'text'],
      ['null', null],
      ['undefined', undefined],
    ];
    for (const [name, error] of reported) {
      it(`${name}: reported`, () => {
        captureRequestError(error, {});
        expect(passed.length).toBe(1);
        expect(Object.is(passed[0], error)).toBe(true);
      });
    }
  });
});
