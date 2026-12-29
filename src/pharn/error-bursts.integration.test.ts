import type { ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { sleep, waitFor } from '../../test/support.js';
import { schemaErrors, startIntake, type Intake } from './fixtures/intake.js';
import {
  COUNT_FLUSH_MS,
  countRequest,
  DEFAULT_PAUSE_MS,
  MAX_HELD_ERRORS,
  MAX_IN_FLIGHT,
} from './in-process.js';
import { reportNextError, type NextErrorReporterOptions } from './next.js';
import type { PharnPayload, PharnPayloadGroup } from './payload.js';

// CORE-1142: a burst of errors on one warm serverless instance. Repeats within a second leave as one
// group with their count, and what the in-flight limit or a failed send holds back leaves with a later send.

/** Test values, not credentials: built so no secret scanner reads them as ones. */
const KEY = ['test', 'key', 'burst'].join('-');
const OTHER_KEY = ['test', 'key', 'burst', 'other'].join('-');
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const ROOT = '/var/task';
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');
const SHARED_STATE = Symbol.for('pharn-node-diagnostics.pharn.inProcess');

type TestGlobal = {
  [REQUEST_CONTEXT]?: unknown;
  [SHARED_STATE]?: { window?: { timer: NodeJS.Timeout } | undefined };
};

let intake: Intake;
let handed: Promise<unknown>[];
let warnings: Error[];
let fetchSpy: MockInstance<typeof fetch>;
/** How far the test moved the clock the pause and the request count read. */
let elapsedMs: number;

/** Reports the error the route handler `name` throws. The same name and column is the same error. */
function fail(name: string, column = 1, options: NextErrorReporterOptions = {}): void {
  const error = new TypeError('not sent');
  error.stack = [
    'TypeError: not sent',
    `    at ${name} (${ROOT}/.next/server/app/api/${name}/route.js:1:${String(column)})`,
  ].join('\n');
  reportNextError(error, undefined, undefined, { root: ROOT, ...options });
}

function times(count: number, run: (index: number) => void): void {
  for (let i = 0; i < count; i += 1) run(i);
}

function bodies(): PharnPayload[] {
  return intake.requests.map((request) => JSON.parse(request.body) as PharnPayload);
}

/** Each error's count in `groups`, by the name of the handler that threw it. */
function countsOf(groups: readonly PharnPayloadGroup[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { frames, count } of groups) {
    const name = frames[0]?.function ?? '';
    counts[name] = (counts[name] ?? 0) + count;
  }
  return counts;
}

function errorsReceived(): number {
  return bodies()
    .flatMap((body) => body.groups)
    .reduce((sum, group) => sum + group.count, 0);
}

/** Resolves once everything handed to `waitUntil` so far has ended. */
async function settled(): Promise<void> {
  await Promise.all(handed);
}

function refuse(retryAfter?: string): (res: ServerResponse) => void {
  return (res) => {
    res.writeHead(429, retryAfter === undefined ? {} : { 'retry-after': retryAfter }).end();
  };
}

/** A 503 with a retry-after, which is not read: only a 429's is. */
function unavailable(res: ServerResponse): void {
  res.writeHead(503, { 'retry-after': '30' }).end();
}

function accept(res: ServerResponse): void {
  res.writeHead(202).end();
}

/** Makes the intake keep its answers; the returned function gives them all, and each later one. */
function withhold(): (answer: (res: ServerResponse) => void) => void {
  const waiting: ServerResponse[] = [];
  intake.respond((res) => waiting.push(res));
  return (answer) => {
    intake.respond(answer);
    for (const res of waiting.splice(0)) answer(res);
  };
}

/** Reports MAX_IN_FLIGHT different errors and resolves once the intake holds their requests. */
async function fillInFlight(): Promise<void> {
  times(MAX_IN_FLIGHT, (i) => fail(`first${String(i)}`));
  await waitFor(() => intake.requests.length === MAX_IN_FLIGHT, 10_000, 'the limit in flight');
}

beforeEach(async () => {
  intake = await startIntake();
  handed = [];
  warnings = [];
  elapsedMs = 0;
  delete (globalThis as TestGlobal)[SHARED_STATE];
  (globalThis as TestGlobal)[REQUEST_CONTEXT] = {
    get: () => ({ waitUntil: (promise: Promise<unknown>) => handed.push(promise) }),
  };
  for (const name of [
    'PHARN_NODE_DIAGNOSTICS_COMMIT',
    'PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY',
    'NEXT_PHASE',
  ]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION', undefined);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR', undefined);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', KEY);
  vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_URL', intake.url);
  vi.stubEnv('VERCEL_ENV', 'production');
  vi.stubEnv('VERCEL_GIT_COMMIT_SHA', COMMIT);
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() + elapsedMs);
  vi.spyOn(process, 'emitWarning').mockImplementation((warning) => {
    warnings.push(warning as Error);
  });
  fetchSpy = vi.spyOn(globalThis, 'fetch');
});
afterEach(async () => {
  await settled();
  // A window still open would close in a later test and send what this one left held.
  clearTimeout((globalThis as TestGlobal)[SHARED_STATE]?.window?.timer);
  delete (globalThis as TestGlobal)[REQUEST_CONTEXT];
  delete (globalThis as TestGlobal)[SHARED_STATE];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await intake.close();
});

describe('repeats of an error', () => {
  it('500 identical errors within a second arrive as at most 4 requests with a total count of 500', async () => {
    times(500, () => fail('GET'));
    await settled();
    expect(intake.requests.length).toBeLessThanOrEqual(4);
    expect(errorsReceived()).toBe(500);
    const groups = bodies().flatMap((body) => body.groups);
    expect(new Set(groups.map((group) => group.signature)).size).toBe(1);
    for (const body of bodies()) expect(schemaErrors(body)).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('a lone error hands only its send to waitUntil, and every repeat hands the one promise of the window', async () => {
    fail('GET');
    expect(handed).toHaveLength(1);
    await handed[0];
    expect(errorsReceived()).toBe(1);

    fail('GET');
    fail('GET');
    expect(handed).toHaveLength(3);
    expect(handed[2]).toBe(handed[1]);
    expect(handed[1]).not.toBe(handed[0]);
    await handed[1];
    expect(bodies().map((body) => countsOf(body.groups))).toEqual([{ GET: 1 }, { GET: 2 }]);

    // The window is over: the next one leaves at once again.
    fail('GET');
    await handed[3];
    expect(intake.requests).toHaveLength(3);
  });

  it('errors whose stacks differ but have one signature leave as one group', async () => {
    fail('GET', 1);
    fail('GET', 2);
    times(2, () => fail('GET', 1));
    times(3, () => fail('GET', 2));
    await settled();
    expect(intake.requests).toHaveLength(3);
    expect(bodies()[2]?.groups).toHaveLength(1);
    expect(bodies()[2]?.groups[0]).toMatchObject({ count: 5, commit: COMMIT, origin: 'handled' });
  });

  it('a clock that steps back between two repeats still gives a group the intake accepts', async () => {
    const clock = vi.spyOn(Date, 'now');
    for (const time of [5000, 4000, 2000, 3000]) {
      clock.mockReturnValue(time);
      fail('GET');
    }
    clock.mockRestore();
    await settled();
    expect(bodies()[1]?.groups[0]).toMatchObject({ count: 3, firstSeen: 2000, lastSeen: 4000 });
  });

  it('errors reported with different keys never share a request', async () => {
    times(3, () => fail('GET'));
    times(5, () => fail('GET', 1, { key: OTHER_KEY }));
    await settled();
    const received: Record<string, number> = {};
    for (const { headers, body } of intake.requests) {
      const { groups } = JSON.parse(body) as PharnPayload;
      const key = String(headers.authorization);
      received[key] = (received[key] ?? 0) + (countsOf(groups)['GET'] ?? 0);
    }
    expect(received).toEqual({ [`Bearer ${KEY}`]: 3, [`Bearer ${OTHER_KEY}`]: 5 });
    expect(intake.requests).toHaveLength(4);
  });

  it('a version 2 body carries the count too', async () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION', '2');
    times(4, () => fail('GET'));
    await settled();
    expect(bodies().map((body) => countsOf(body.groups))).toEqual([{ GET: 1 }, { GET: 3 }]);
    for (const body of bodies()) expect(schemaErrors(body, 2)).toEqual([]);
  });
});

describe('the in-flight limit', () => {
  it('keeps at most 10 sends in flight, and the count of the errors past that arrives with the next send', async () => {
    const answerAll = withhold();
    await fillInFlight();
    times(7, () => fail('X'));
    times(5, () => fail('Y'));
    await sleep(50);
    expect(fetchSpy).toHaveBeenCalledTimes(10);
    expect(warnings).toEqual([]);

    answerAll(accept);
    await settled();
    expect(intake.requests).toHaveLength(11);
    expect(countsOf(bodies()[10]?.groups ?? [])).toEqual({ X: 7, Y: 5 });
    expect(errorsReceived()).toBe(22);
    expect(warnings).toEqual([]);
  });

  it('errors still held back when their window ends leave when a send ends, inside that send’s promise', async () => {
    const answerAll = withhold();
    await fillInFlight();
    const sends = [...handed];
    times(3, () => fail('X'));
    await handed.at(-1);
    expect(fetchSpy).toHaveBeenCalledTimes(10);

    answerAll(accept);
    await Promise.all(sends);
    expect(intake.requests).toHaveLength(11);
    expect(countsOf(bodies()[10]?.groups ?? [])).toEqual({ X: 3 });
  });

  it('holds 50 different errors: one past them is reported once, and the held ones all arrive', async () => {
    const answerAll = withhold();
    await fillInFlight();
    times(MAX_HELD_ERRORS, (i) => fail(`held${String(i)}`));
    expect(warnings).toEqual([]);
    fail('lost');
    fail('lostToo');
    // A repeat of a held error needs no room.
    fail('held0');
    expect(warnings.map((warning) => warning.message)).toEqual([
      'pharn.dev link: 50 different errors are waiting to be sent; an error was not sent',
    ]);

    answerAll(accept);
    await settled();
    const counts = countsOf(bodies()[10]?.groups ?? []);
    expect(Object.keys(counts)).toHaveLength(MAX_HELD_ERRORS);
    expect(counts['held0']).toBe(2);
    expect(errorsReceived()).toBe(MAX_IN_FLIGHT + MAX_HELD_ERRORS + 1);
    expect(warnings).toHaveLength(1);
  });
});

describe('a failed send', () => {
  it('a 429 pauses sending for the retry-after time, and what was counted leaves after it', async () => {
    intake.respond(refuse('30'));
    fail('A');
    await settled();
    times(2, () => fail('A'));
    times(5, () => fail('B'));
    elapsedMs = 20_000;
    fail('C');
    await sleep(50);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    intake.respond(accept);
    elapsedMs = 30_000;
    fail('D');
    await settled();
    expect(intake.requests).toHaveLength(2);
    expect(countsOf(bodies()[1]?.groups ?? [])).toEqual({ A: 3, B: 5, C: 1, D: 1 });
    expect(schemaErrors(bodies()[1])).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it.each([
    ['of 3600 s for 60 s', () => '3600', 59_000, 60_000],
    ['of 0 for 1 s', () => '0', 0, 1000],
    ['that is missing for 5 s', () => undefined, 4000, 5000],
    ['that cannot be read for 5 s', () => 'soon', 4000, 5000],
    // An HTTP date has whole seconds, so this one is 29 to 30 s away.
    [
      'that is a date until then',
      () => new Date(Date.now() + 30_000).toUTCString(),
      28_000,
      30_000,
    ],
  ])('a retry-after %s', async (_name, retryAfter, pausedAt, resumedAt) => {
    intake.respond(refuse(retryAfter()));
    fail('A');
    await settled();
    elapsedMs = pausedAt;
    fail('B');
    await sleep(50);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    intake.respond(accept);
    elapsedMs = resumedAt;
    fail('C');
    await settled();
    expect(intake.requests).toHaveLength(2);
    expect(countsOf(bodies()[1]?.groups ?? [])).toEqual({ A: 1, B: 1, C: 1 });
  });

  it('countRequest sends nothing during the pause, and the first one after it sends the counts and the held errors', async () => {
    countRequest();
    elapsedMs = 30_000;
    intake.respond(refuse('60'));
    fail('A');
    await settled();
    elapsedMs = COUNT_FLUSH_MS + 1000;
    countRequest();
    await sleep(50);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    intake.respond(accept);
    elapsedMs = 30_000 + 60_000;
    countRequest();
    await settled();
    expect(intake.requests).toHaveLength(2);
    expect(bodies()[1]?.traffic).toEqual([{ commit: COMMIT, requests: 3, dropped: 0 }]);
    expect(countsOf(bodies()[1]?.groups ?? [])).toEqual({ A: 1 });
  });

  it('after a pause that filled the 50 places, a new error is sent with them, not lost', async () => {
    intake.respond(refuse('30'));
    fail('A');
    await settled();
    times(MAX_HELD_ERRORS - 1, (i) => fail(`held${String(i)}`));
    intake.respond(accept);
    elapsedMs = 30_000;
    fail('D');
    await settled();
    expect(errorsReceived()).toBe(1 + MAX_HELD_ERRORS + 1);
    // Only the 429 was reported.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('429');
  });

  it.each<[number, (res: ServerResponse) => void]>([
    [429, refuse('30')],
    [503, unavailable],
  ])(
    'a refused error that no longer fits is named in the one report of the %i',
    async (status, answer) => {
      const answerAll = withhold();
      await fillInFlight();
      times(MAX_HELD_ERRORS, (i) => fail(`held${String(i)}`));
      answerAll(answer);
      await settled();
      expect(intake.requests).toHaveLength(MAX_IN_FLIGHT);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toMatch(
        new RegExp(`status ${String(status)}; 50 other errors .* 1 of its errors`),
      );

      intake.respond(accept);
      elapsedMs = 30_000;
      fail('held0');
      await settled();
      expect(intake.requests).toHaveLength(MAX_IN_FLIGHT + 1);
      expect(bodies()[MAX_IN_FLIGHT]?.groups).toHaveLength(MAX_HELD_ERRORS);
    },
  );

  it.each<[string, (res: ServerResponse) => void]>([
    ['a 503', unavailable],
    ['a network error', (res) => res.destroy()],
  ])('%s puts the errors of its request back and pauses sending for 5 s', async (_name, answer) => {
    intake.respond(answer);
    fail('A');
    await settled();
    // The window closes inside the pause, a second before its end, and sends nothing.
    elapsedMs = 3000;
    fail('B');
    await settled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    intake.respond(accept);
    elapsedMs = DEFAULT_PAUSE_MS;
    fail('C');
    await settled();
    expect(intake.requests).toHaveLength(2);
    expect(countsOf(bodies()[1]?.groups ?? [])).toEqual({ A: 1, B: 1, C: 1 });
    expect(schemaErrors(bodies()[1])).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('repeats whose request got a 503 arrive after the pause with those counted meanwhile, none lost or counted twice', async () => {
    let answers = 0;
    intake.respond((res) => {
      answers += 1;
      if (answers === 2) unavailable(res);
      else accept(res);
    });
    times(10, () => fail('GET'));
    await settled();
    // Paused: these are added to the 9 that came back.
    times(5, () => fail('GET'));
    await settled();
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    elapsedMs = DEFAULT_PAUSE_MS;
    fail('GET');
    await settled();
    // The intake took the first and the last: 16, as many as were reported.
    expect(bodies().map((body) => countsOf(body.groups))).toEqual([
      { GET: 1 },
      { GET: 9 },
      { GET: 15 },
    ]);
  });

  it('a 400 loses the errors of its request and does not pause', async () => {
    intake.respond((res) => res.writeHead(400).end());
    fail('A');
    await settled();
    intake.respond(accept);
    fail('B');
    await settled();
    expect(intake.requests).toHaveLength(2);
    expect(countsOf(bodies()[1]?.groups ?? [])).toEqual({ B: 1 });
  });
});

describe('requests counted while errors are held', () => {
  /** Leaves A held twice with a pause of 30 s and no window open, however long the send took. */
  async function holdTwoThroughPause(): Promise<void> {
    intake.respond(refuse('30'));
    fail('A');
    // The 429 was read.
    await settled();
    fail('A');
    // The window has closed.
    await settled();
  }

  it('the first request counted after a pause sends the held errors and the counts in one request, less than a minute after the first count', async () => {
    countRequest();
    await holdTwoThroughPause();
    elapsedMs = 20_000;
    times(100, () => countRequest());
    await sleep(50);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    intake.respond(accept);
    elapsedMs = 30_000;
    countRequest();
    await settled();
    expect(intake.requests).toHaveLength(2);
    expect(countsOf(bodies()[1]?.groups ?? [])).toEqual({ A: 2 });
    expect(bodies()[1]?.traffic).toEqual([{ commit: COMMIT, requests: 102, dropped: 0 }]);
    // Nothing is held any more, so the next counted request sends nothing.
    countRequest();
    await sleep(50);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('requests counted while a window is open add no request: its end sends the repeats and the counts', async () => {
    times(100, () => {
      fail('A');
      countRequest();
    });
    await settled();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(bodies().map((body) => countsOf(body.groups))).toEqual([{ A: 1 }, { A: 99 }]);
    expect(bodies()[1]?.traffic).toEqual([{ commit: COMMIT, requests: 100, dropped: 0 }]);
  });

  it('an error sent with no window open leaves at once when it next occurs, inside another error’s window', async () => {
    countRequest();
    await holdTwoThroughPause();
    intake.respond(accept);
    elapsedMs = COUNT_FLUSH_MS;
    countRequest();
    await settled();
    expect(countsOf(bodies()[1]?.groups ?? [])).toEqual({ A: 2 });

    fail('B');
    times(2, () => fail('A'));
    // The first A hands its own send, the second one the window's promise.
    expect(handed.at(-2)).not.toBe(handed.at(-1));
    await settled();
    expect(intake.requests).toHaveLength(5);
    // B and the first A leave together, so their order is not fixed.
    expect(
      bodies()
        .slice(2)
        .map((body) => countsOf(body.groups)),
    ).toEqual(expect.arrayContaining([{ B: 1 }, { A: 1 }]));
  });
});
