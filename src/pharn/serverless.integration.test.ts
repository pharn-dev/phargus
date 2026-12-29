import type { ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { schemaErrors, startIntake, type Intake } from './fixtures/intake.js';
import { COUNT_FLUSH_MS, DEFAULT_PAUSE_MS, flush } from './in-process.js';
import { reportError, wrapHandler, type ErrorReporterOptions, type PharnPayload } from './index.js';

// CORE-1152: errors and request counts from a serverless function without Next.js, AWS Lambda first.
// Lambda freezes the instance once the handler's promise settles and has no `waitUntil`, so what an
// invocation sends has to end before that.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'serverless'].join('-');
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');
const SHARED_STATE = Symbol.for('pharn-node-diagnostics.pharn.inProcess');

type TestGlobal = { [REQUEST_CONTEXT]?: unknown; [SHARED_STATE]?: unknown };

let intake: Intake;
let warnings: Error[];
let fetchSpy: MockInstance<typeof fetch>;
/** How far the test moved the clock the pause and the request count read. */
let elapsedMs: number;

function bodies(): PharnPayload[] {
  return intake.requests.map((request) => JSON.parse(request.body) as PharnPayload);
}

/** The requests every received body counts for COMMIT, added up. */
function requestsReceived(): number {
  return bodies()
    .flatMap((body) => body.traffic ?? [])
    .filter((traffic) => traffic.commit === COMMIT)
    .reduce((sum, traffic) => sum + traffic.requests, 0);
}

/** Makes the intake answer 202 after `ms`; the returned function says how often it has answered. */
function answerAfter(ms: number): () => number {
  let answered = 0;
  intake.respond((res) => {
    setTimeout(() => {
      answered += 1;
      res.writeHead(202).end();
    }, ms);
  });
  return () => answered;
}

/** A healthy handler, whatever it is called with. */
const healthy: (...args: unknown[]) => Promise<string> = () => Promise.resolve('ok');

/** A handler that rejects with `value`. */
function failing(value: unknown): (...args: unknown[]) => Promise<never> {
  return () => Promise.reject(value as Error);
}

/** A handler that catches its error, reports it and answers 500. */
const catching: (...args: unknown[]) => Promise<{ statusCode: number }> = async () => {
  try {
    return await failing(new TypeError('card 4242 declined'))();
  } catch (error) {
    await reportError(error);
    return { statusCode: 500 };
  }
};

/** Makes the intake hold its answers; the returned function sends them, and answers 202 from then on. */
function holdAnswers(): () => void {
  const waiting: ServerResponse[] = [];
  intake.respond((res) => waiting.push(res));
  return () => {
    intake.respond((res) => res.writeHead(202).end());
    for (const res of waiting) res.writeHead(202).end();
  };
}

/** The result of a healthy invocation that sends: counts have waited a minute for it. */
async function invokeWithCountsDue(
  options: ErrorReporterOptions,
  ...args: unknown[]
): Promise<string> {
  const handler = wrapHandler(healthy, options);
  await handler(...args);
  elapsedMs += COUNT_FLUSH_MS;
  return handler(...args);
}

beforeEach(async () => {
  intake = await startIntake();
  warnings = [];
  elapsedMs = 0;
  delete (globalThis as TestGlobal)[SHARED_STATE];
  for (const name of [
    'NEXT_PHASE',
    'PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY',
    'PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION',
    'PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR',
    'VERCEL_ENV',
  ]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', KEY);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_URL', intake.url);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_COMMIT', COMMIT);
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() + elapsedMs);
  vi.spyOn(process, 'emitWarning').mockImplementation((warning) => {
    warnings.push(warning as Error);
  });
  fetchSpy = vi.spyOn(globalThis, 'fetch');
});
afterEach(async () => {
  try {
    // The sends in flight end before the intake closes.
    await flush();
  } finally {
    delete (globalThis as TestGlobal)[REQUEST_CONTEXT];
    delete (globalThis as TestGlobal)[SHARED_STATE];
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await intake.close();
  }
});

describe('wrapHandler', () => {
  it('a handler that throws: the intake has answered with the error, its commit and the invocation before the wrapper rejects', async () => {
    const answered = answerAfter(200);
    const error = new TypeError('card 4242 declined');
    const handler = wrapHandler(failing(error));
    await expect(handler({ path: '/orders/private' }, { awsRequestId: 'id-77' })).rejects.toBe(
      error,
    );
    expect(answered()).toBe(1);
    expect(bodies()).toMatchObject([
      {
        groups: [{ class: 'TypeError', origin: 'handled', commit: COMMIT, count: 1 }],
        traffic: [{ commit: COMMIT, requests: 1, dropped: 0 }],
      },
    ]);
    expect(schemaErrors(bodies()[0])).toEqual([]);
    expect(intake.requests[0]?.body).not.toMatch(/4242|private|id-77/);
    expect(warnings).toEqual([]);
  });

  it('100 invocations of a warm instance: the first 99 send nothing, the 100th a minute later sends one request that counts 100', async () => {
    const handler = wrapHandler(healthy);
    for (let i = 0; i < 99; i += 1) await handler();
    expect(fetchSpy).not.toHaveBeenCalled();
    elapsedMs = COUNT_FLUSH_MS;
    await expect(handler()).resolves.toBe('ok');
    expect(bodies()).toMatchObject([
      { groups: [], traffic: [{ commit: COMMIT, requests: 100, dropped: 0 }] },
    ]);
    expect(schemaErrors(bodies()[0])).toEqual([]);
  });

  it('100 invocations 3 s apart, the last one failing: the counts of all requests add up to 100', async () => {
    const handler = wrapHandler((last: boolean) =>
      last ? Promise.reject(new Error('x')) : Promise.resolve('ok'),
    );
    for (let i = 0; i < 99; i += 1) {
      elapsedMs = i * 3000;
      await handler(false);
    }
    elapsedMs = 99 * 3000;
    await expect(handler(true)).rejects.toThrow('x');
    expect(requestsReceived()).toBe(100);
    // One a minute over 5 minutes, and the error's.
    expect(intake.requests.length).toBeGreaterThan(1);
    expect(intake.requests.length).toBeLessThanOrEqual(6);
    expect(bodies().flatMap((body) => body.groups)).toMatchObject([{ class: 'Error', count: 1 }]);
  });

  it.each<[string, () => { options?: ErrorReporterOptions; context?: unknown }]>([
    [
      'the intake answers 500',
      () => {
        intake.respond((res) => res.writeHead(500).end());
        return {};
      },
    ],
    [
      'the intake drops the connection',
      () => {
        intake.respond((res) => res.destroy());
        return {};
      },
    ],
    [
      'the intake never answers',
      () => {
        intake.respond(() => undefined);
        return { options: { timeoutMs: 100 } };
      },
    ],
    ['the key is malformed', () => ({ options: { key: 'bad key' } })],
  ])('a healthy result is returned and one failure reported when %s', async (_name, setUp) => {
    const { options = {} } = setUp();
    await expect(invokeWithCountsDue(options)).resolves.toBe('ok');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toMatch(/^pharn\.dev link: /);
    expect(warnings[0]?.message).not.toContain('bad key');
  });

  it('a context whose getRemainingTimeInMillis throws or gives no usable number changes neither the result nor the wait for the send', async () => {
    const answered = answerAfter(50);
    const broken = [
      () => {
        throw new Error('no time');
      },
      () => undefined,
      () => Number.NaN,
      () => Infinity,
      () => -Infinity,
      () => 2 ** 32,
    ];
    for (const [index, getRemainingTimeInMillis] of broken.entries()) {
      await expect(invokeWithCountsDue({}, {}, { getRemainingTimeInMillis })).resolves.toBe('ok');
      expect(answered()).toBe(index + 1);
    }
    expect(requestsReceived()).toBe(2 * broken.length);
    expect(warnings).toEqual([]);
  });

  it('a failure to flush is reported, and the result and the handler’s own error pass through', async () => {
    // What another version of the package left on `globalThis`: a state without the sends.
    (globalThis as TestGlobal)[SHARED_STATE] = { requests: 0, since: 0, errors: new Map() };
    await expect(wrapHandler(healthy)()).resolves.toBe('ok');
    expect(warnings).toHaveLength(1);
    const error = new Error('x');
    await expect(wrapHandler(failing(error))()).rejects.toBe(error);
    delete (globalThis as TestGlobal)[SHARED_STATE];
  });

  it.each<[string, (context: unknown) => unknown[]]>([
    ['(event, context)', (context) => [{}, context]],
    ['(event, responseStream, context)', (context) => [null, { write: () => true }, context]],
  ])(
    'waits for a hung intake no longer than the time left less 500 ms, called as %s',
    async (_name, argsOf) => {
      const release = holdAnswers();
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const args = argsOf({ getRemainingTimeInMillis: () => 700 });
      const started = Date.now();
      await expect(invokeWithCountsDue({}, ...args)).resolves.toBe('ok');
      const waited = Date.now() - started;
      expect(waited).toBeGreaterThanOrEqual(150);
      expect(waited).toBeLessThan(2500);
      // The wait itself: 700 ms left less the 500 ms kept back.
      expect(timers).toHaveBeenCalledWith(expect.any(Function), 200);
      release();
    },
  );

  it('rejects with the handler’s own value, not the intake’s failure, also for a synchronous throw and a value that is no Error', async () => {
    intake.respond((res) => res.writeHead(500).end());
    const error = new RangeError('x');
    const throwing = (): Promise<string> => {
      throw error;
    };
    await expect(wrapHandler(throwing)()).rejects.toBe(error);
    elapsedMs += DEFAULT_PAUSE_MS;
    await expect(wrapHandler(failing('just text'))()).rejects.toBe('just text');
    // The first error, then in the second invocation that error again and its own.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(warnings).toHaveLength(1);
  });

  it('after a failure worth another attempt the error and the counts leave with the first invocation after the pause', async () => {
    intake.respond((res) => res.writeHead(500).end());
    await expect(wrapHandler(failing(new TypeError('x')))()).rejects.toThrow('x');
    intake.respond((res) => res.writeHead(202).end());
    const handler = wrapHandler(healthy);
    await handler();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    elapsedMs = DEFAULT_PAUSE_MS;
    await handler();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(bodies()[1]).toMatchObject({
      groups: [{ class: 'TypeError', count: 1 }],
      traffic: [{ commit: COMMIT, requests: 3, dropped: 0 }],
    });
  });
});

describe('reportError', () => {
  it('a handler that catches: the intake has answered with the error before the handler returns its 500', async () => {
    const answered = answerAfter(200);
    await expect(catching()).resolves.toEqual({ statusCode: 500 });
    expect(answered()).toBe(1);
    expect(bodies()).toMatchObject([
      { groups: [{ class: 'TypeError', origin: 'handled', commit: COMMIT, count: 1 }] },
    ]);
    expect(bodies()[0]?.traffic).toBeUndefined();
    expect(schemaErrors(bodies()[0])).toEqual([]);
    expect(intake.requests[0]?.body).not.toContain('4242');
  });

  it('never rejects: a malformed key is reported to onError, which it does not quote', async () => {
    const told: Error[] = [];
    await expect(
      reportError(new Error('x'), { key: 'bad key', onError: (error) => told.push(error) }),
    ).resolves.toBeUndefined();
    expect(told).toHaveLength(1);
    expect(told[0]?.message).not.toContain('bad key');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('where the platform has a waitUntil, hands it a promise that lasts as long as the send', async () => {
    const answered = answerAfter(100);
    const handed: Promise<unknown>[] = [];
    (globalThis as TestGlobal)[REQUEST_CONTEXT] = {
      get: () => ({ waitUntil: (promise: Promise<unknown>) => handed.push(promise) }),
    };
    void reportError(new Error('x'));
    expect(handed).toHaveLength(1);
    await handed[0];
    expect(answered()).toBe(1);
  });

  it('inside a wrapped handler a hung intake holds the invocation no longer than the time left less 500 ms', async () => {
    const release = holdAnswers();
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const started = Date.now();
    await expect(
      wrapHandler(catching)({}, { getRemainingTimeInMillis: () => 700 }),
    ).resolves.toEqual({ statusCode: 500 });
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(150);
    expect(waited).toBeLessThan(2500);
    expect(timers).toHaveBeenCalledWith(expect.any(Function), 200);
    release();
  });

  it('inside a wrapped handler: the intake has answered with the error and the invocation before the wrapper returns', async () => {
    const answered = answerAfter(200);
    await expect(wrapHandler(catching)()).resolves.toEqual({ statusCode: 500 });
    expect(answered()).toBe(1);
    expect(bodies()).toMatchObject([
      {
        groups: [{ class: 'TypeError', count: 1 }],
        traffic: [{ commit: COMMIT, requests: 1, dropped: 0 }],
      },
    ]);
    // Once the invocation has ended, `reportError` waits by itself again.
    await reportError(new RangeError('x'));
    expect(answered()).toBe(2);
  });
});

describe('without a key', () => {
  it.each([
    ['no key', undefined],
    ['an empty key', ''],
  ])('%s: results and errors pass through and fetch is never called', async (_name, key) => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', key);
    const error = new Error('x');
    await expect(invokeWithCountsDue({})).resolves.toBe('ok');
    await expect(wrapHandler(failing(error))()).rejects.toBe(error);
    await expect(reportError(error)).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });
});
