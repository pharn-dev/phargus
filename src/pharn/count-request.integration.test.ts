import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { repoRoot, sleep, waitFor } from '../../test/support.js';
import { schemaErrors, startIntake, type Intake } from './fixtures/intake.js';
import {
  COUNT_FLUSH_MS,
  countRequest,
  DEFAULT_PAUSE_MS,
  holdError,
  openLink,
  startSend,
  type Link,
} from './in-process.js';
import { reportNextError } from './next.js';
import type { PharnPayload } from './payload.js';

// CORE-1140: `countRequest` counts the requests one warm serverless instance serves. The counts
// leave with the next error, or on their own at most once a minute, never one network request per
// request, in the `traffic` field the v1 schema already has.

/** Test values, not credentials: built so no secret scanner reads them as ones. */
const KEY = ['test', 'key', 'count'].join('-');
const PREVIEW_KEY = ['test', 'key', 'count', 'preview'].join('-');
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');
const SHARED_STATE = Symbol.for('pharn-node-diagnostics.pharn.inProcess');

type TestGlobal = {
  [REQUEST_CONTEXT]?: unknown;
  [SHARED_STATE]?: { requests: number; window?: { timer: NodeJS.Timeout } | undefined };
};

let intake: Intake;
let handed: Promise<unknown>[];
let warnings: Error[];
let fetchSpy: MockInstance<typeof fetch>;
/** How far the test moved the clock `countRequest` reads. */
let elapsedMs: number;

function count(requests: number): void {
  for (let i = 0; i < requests; i += 1) countRequest();
}

function reportError(): void {
  reportNextError(new TypeError('not sent'), undefined, undefined, { root: repoRoot });
}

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

function errorsReceived(): number {
  return bodies()
    .flatMap((body) => body.groups)
    .filter((group) => group.commit === COMMIT)
    .reduce((sum, group) => sum + group.count, 0);
}

/** Resolves once every send started so far has ended. */
async function settled(): Promise<void> {
  await Promise.all(handed);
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

describe('countRequest', () => {
  it('1,000 requests with 3 errors among them reach the intake as 1,000 requests and 3 errors of the commit, in valid bodies', async () => {
    count(250);
    reportError();
    count(350);
    reportError();
    count(400);
    reportError();
    await settled();
    expect(intake.requests).toHaveLength(3);
    expect(requestsReceived()).toBe(1000);
    expect(errorsReceived()).toBe(3);
    for (const body of bodies()) expect(schemaErrors(body)).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('1,000 requests, then 3 errors: the first send carries traffic.requests 1,000 and the others no traffic', async () => {
    count(1000);
    reportError();
    reportError();
    reportError();
    await settled();
    expect(
      bodies()
        .map((body) => body.traffic)
        .filter((traffic) => traffic !== undefined),
    ).toEqual([[{ commit: COMMIT, requests: 1000, dropped: 0 }]]);
    expect(errorsReceived()).toBe(3);
    for (const body of bodies()) expect(schemaErrors(body)).toEqual([]);
  });

  it('adds no network request per invocation: 1,000 requests within a minute send nothing, the next one after it sends one request with all of them', async () => {
    count(1000);
    await sleep(50);
    expect(fetchSpy).not.toHaveBeenCalled();
    elapsedMs = COUNT_FLUSH_MS;
    count(1);
    await settled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(bodies()).toMatchObject([
      { groups: [], traffic: [{ commit: COMMIT, requests: 1001, dropped: 0 }] },
    ]);
    expect(schemaErrors(bodies()[0])).toEqual([]);
  });

  it('sends counts on their own at most once a minute, and loses none', async () => {
    // 1,000 requests, one every 600 ms: 10 minutes.
    for (let i = 0; i < 1000; i += 1) {
      elapsedMs = i * 600;
      count(1);
    }
    await settled();
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(5);
    expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(10);
    reportError();
    await settled();
    expect(requestsReceived()).toBe(1000);
  });

  it('requests two minutes apart are sent two at a time, never one network request each', async () => {
    for (let i = 0; i < 10; i += 1) {
      elapsedMs = i * 120_000;
      count(1);
    }
    await settled();
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(requestsReceived()).toBe(10);
  });

  it('hands a count send to waitUntil, and without one the send still happens', async () => {
    count(1);
    elapsedMs = COUNT_FLUSH_MS;
    count(1);
    expect(handed).toHaveLength(1);
    await expect(handed[0]).resolves.toBeUndefined();
    expect(intake.requests).toHaveLength(1);

    delete (globalThis as TestGlobal)[REQUEST_CONTEXT];
    count(1);
    elapsedMs = 2 * COUNT_FLUSH_MS + 1000;
    count(1);
    await waitFor(
      () => intake.requests.length === 2,
      10_000,
      () => 'a second request',
    );
    expect(handed).toHaveLength(1);
    expect(requestsReceived()).toBe(4);
  });

  it('a failed send worth another attempt puts its counts back for the next one, with no send per request meanwhile', async () => {
    intake.respond((res) => res.writeHead(500).end());
    count(1);
    elapsedMs = COUNT_FLUSH_MS;
    count(9);
    await settled();
    count(20);
    // Past the pause: counts alone still wait for their minute.
    elapsedMs = COUNT_FLUSH_MS + DEFAULT_PAUSE_MS;
    count(20);
    await settled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(warnings).toHaveLength(1);

    intake.respond((res) => res.writeHead(202).end());
    reportError();
    await settled();
    expect(bodies()[1]?.traffic).toEqual([{ commit: COMMIT, requests: 50, dropped: 0 }]);
  });

  it('a refused key is reported once and its counts are not sent again', async () => {
    intake.respond((res) => res.writeHead(401).end());
    count(10);
    reportError();
    await settled();
    expect(warnings.map((warning) => warning.message)).toEqual([
      expect.stringMatching(/^pharn\.dev link: .*refused/),
    ]);
    intake.respond((res) => res.writeHead(202).end());
    reportError();
    await settled();
    expect(bodies()[1]?.traffic).toBeUndefined();
  });

  it('two copies of the module, as a bundler makes for a route and instrumentation.ts, share one count and one failure streak', async () => {
    vi.resetModules();
    const other = await import('./next.js');
    expect(other.reportNextError).not.toBe(reportNextError);
    count(7);
    other.reportNextError(new Error('x'));
    await settled();
    expect(bodies()[0]?.traffic).toEqual([{ commit: COMMIT, requests: 7, dropped: 0 }]);

    intake.respond((res) => res.writeHead(500).end());
    reportError();
    other.reportNextError(new Error('x'));
    await settled();
    expect(warnings).toHaveLength(1);
  });

  it('a count send that failed does not use up onError: the next failed error send still calls it, once per streak', async () => {
    intake.respond((res) => res.writeHead(500).end());
    const told: Error[] = [];
    // An inline callback, a new function on every call, as an app writes it.
    const failError = (): void => {
      reportNextError(new Error('x'), undefined, undefined, {
        root: repoRoot,
        onError: (error) => told.push(error),
      });
    };
    const failCount = (): void => {
      count(1);
      elapsedMs += COUNT_FLUSH_MS;
      count(1);
    };
    failCount();
    await settled();
    expect(warnings).toHaveLength(1);
    elapsedMs += DEFAULT_PAUSE_MS;
    failError();
    failError();
    await settled();
    expect(told).toHaveLength(1);
    failCount();
    await settled();
    expect(warnings).toHaveLength(1);

    // A success ends the streak for both; this time onError hears first.
    intake.respond((res) => res.writeHead(202).end());
    elapsedMs += DEFAULT_PAUSE_MS;
    reportError();
    await settled();
    intake.respond((res) => res.writeHead(500).end());
    failError();
    await settled();
    expect(told).toHaveLength(2);
    expect(warnings).toHaveLength(1);
    failCount();
    await settled();
    failCount();
    await settled();
    expect(told).toHaveLength(2);
    expect(warnings).toHaveLength(2);
    expect(fetchSpy).toHaveBeenCalledTimes(8);
  });

  it.each([
    ['no key', { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: undefined }],
    ['an empty key', { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: '' }],
    ['a preview deployment without its own key', { VERCEL_ENV: 'preview' }],
    ['next build', { NEXT_PHASE: 'phase-production-build' }],
  ])('counts nothing and never calls fetch with %s', async (_name, env) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    count(5);
    elapsedMs = COUNT_FLUSH_MS;
    count(5);
    await sleep(50);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((globalThis as TestGlobal)[SHARED_STATE]?.requests ?? 0).toBe(0);
    expect(warnings).toEqual([]);
  });

  it('sends a preview deployment’s counts with its preview key', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY', PREVIEW_KEY);
    count(1);
    elapsedMs = COUNT_FLUSH_MS;
    count(1);
    await settled();
    expect(intake.requests.map((request) => request.headers.authorization)).toEqual([
      `Bearer ${PREVIEW_KEY}`,
    ]);
  });

  it('never throws: a bad key is one process warning that does not quote it', () => {
    vi.stubEnv('PHARN_NODE_DIAGNOSTICS_PHARN_KEY', 'bad key');
    count(1);
    elapsedMs = COUNT_FLUSH_MS;
    expect(() => count(3)).not.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toMatch(/^pharn\.dev link: /);
    expect(warnings[0]?.message).not.toContain('bad key');
  });
});

describe('startSend', () => {
  function openedLink(): Link {
    const link = openLink({});
    if (link === undefined) throw new Error('the link is off: no key in the environment');
    return link;
  }

  it('with nothing counted and no groups sends nothing and reports that the payload cannot be sent', async () => {
    await expect(startSend(openedLink())).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnings.map((warning) => warning.message)).toEqual([
      expect.stringContaining('the payload cannot be sent'),
    ]);
  });

  it('never rejects when building an error does: sends nothing and reports the intake’s origin, not the key', async () => {
    holdError(openedLink(), 'an error', 1, () => Promise.reject(new Error('no error')));
    expect(handed).toHaveLength(1);
    await expect(handed[0]).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain(new URL(intake.url).origin);
    expect(warnings[0]?.message).not.toContain(KEY);
  });
});

describe('docs/schema/production-errors.v1.json', () => {
  it('changes only on purpose: pharn-app validates against a byte-equal copy', () => {
    // Line endings normalized: a Windows checkout may hold CRLF.
    const schema = readFileSync(
      join(repoRoot, 'docs', 'schema', 'production-errors.v1.json'),
      'utf8',
    ).replaceAll('\r\n', '\n');
    expect(createHash('sha256').update(schema).digest('hex')).toBe(
      '2ba810cc27a1bf8a1228ae6bcc5c959cbd4b577a3748943cab784f66a8988537',
    );
  });
});
