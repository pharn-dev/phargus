import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecord } from '../agent/error-record.js';
import { createCollector } from '../collector/index.js';
import { makeSample, waitFor } from '../../test/support.js';
import { startIntake, schemaErrors, type Intake } from './fixtures/intake.js';
import { createPharnExporter, type PharnExporter } from './exporter.js';
import type { PharnPayload } from './payload.js';

// CORE-524: the collector listener groups each interval's errors by signature and sends one
// request per interval, through a bounded queue with retries, backoff and a drop counter.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'exporter'].join('-');
const COMMIT = 'abcdef0123456789abcdef0123456789abcdef01';
/** An hour ago: the collector refuses an error more than 24 hours ahead of its clock. */
const T0 = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;

function sample(timestamp: number): Record<string, unknown> {
  return { ...makeSample(timestamp), pid: 7 };
}

function errorLine(n: number, fn = 'loadUser', timestamp = T0 + n): ErrorRecord {
  return {
    type: 'error',
    pid: 7,
    timestamp,
    origin: 'uncaught',
    class: 'TypeError',
    message: `secret message ${String(n)}`,
    frames: [{ file: '/srv/app/dist/users.js', line: 10 + n, column: 3, function: fn }],
  };
}

const exporters: PharnExporter[] = [];
function exporter(options: Parameters<typeof createPharnExporter>[0]): PharnExporter {
  const created = createPharnExporter(options);
  exporters.push(created);
  return created;
}

let intake: Intake;
beforeEach(async () => {
  intake = await startIntake();
});
afterEach(async () => {
  await Promise.all(exporters.splice(0).map((e) => e.close()));
  await intake.close();
  vi.unstubAllGlobals();
});

function bodies(): PharnPayload[] {
  return intake.requests.map((request) => JSON.parse(request.body) as PharnPayload);
}

describe('createPharnExporter as a collector listener', () => {
  it('a local test server receives one batch for the interval that validates against the schema and counts every error', async () => {
    const link = exporter({ key: KEY, url: intake.url, intervalMs: 3_600_000 });
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    collector.subscribe(link.listener);
    // 25 errors of one bug and 3 of another in one window: the window lists only 10 of them.
    const lines: unknown[] = [sample(T0), { type: 'header', pid: 7, commit: COMMIT }];
    for (let n = 0; n < 25; n += 1) lines.push(errorLine(n));
    for (let n = 0; n < 3; n += 1) lines.push(errorLine(100 + n, 'saveUser'));
    lines.push(sample(T0 + 500));
    await collector.consume(Readable.from(lines));
    expect(collector.windows.snapshot().at(-1)?.errors?.items).toHaveLength(10);

    await link.flush();
    expect(intake.requests).toHaveLength(1);
    const [body] = bodies();
    expect(schemaErrors(body)).toEqual([]);
    expect(body?.runtime).toEqual({ name: 'node', version: process.versions.node });
    expect(body?.groups.map((g) => [g.class, g.count, g.commit, g.firstSeen, g.lastSeen])).toEqual([
      ['TypeError', 25, COMMIT, T0, T0 + 24],
      ['TypeError', 3, COMMIT, T0 + 100, T0 + 102],
    ]);
    expect(intake.requests[0]?.body).not.toContain('secret message');
    expect(link.sent).toBe(28);
    expect(link.dropped).toBe(0);
  });

  it('sends one request per interval that saw errors, and none for an empty one', async () => {
    const link = exporter({ key: KEY, url: intake.url, intervalMs: 40 });
    link.listener.error?.(errorLine(1));
    link.listener.error?.(errorLine(2));
    await waitFor(() => intake.requests.length === 1, 5000, 'the first interval');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(intake.requests).toHaveLength(1);
    link.listener.error?.(errorLine(3));
    await waitFor(() => intake.requests.length === 2, 5000, 'the second interval');
    expect(bodies().map((b) => b.groups[0]?.count)).toEqual([2, 1]);
  });

  it('keeps at most 100 groups per interval and counts the errors of the rest as dropped', async () => {
    const link = exporter({ key: KEY, url: intake.url, intervalMs: 3_600_000 });
    for (let n = 0; n < 101; n += 1) link.listener.error?.(errorLine(n, `fn${String(n)}`));
    link.listener.error?.(errorLine(0, 'fn0'));
    await link.flush();
    expect(bodies()[0]?.groups).toHaveLength(100);
    expect(link.sent).toBe(101);
    expect(link.dropped).toBe(1);
  });

  it('retries a 5xx with backoff, then delivers', async () => {
    let answers = 0;
    intake.respond((res) => {
      answers += 1;
      res.writeHead(answers < 3 ? 503 : 202).end();
    });
    const link = exporter({ key: KEY, url: intake.url, intervalMs: 3_600_000, backoffMs: 10 });
    link.listener.error?.(errorLine(1));
    await link.flush();
    expect(intake.requests).toHaveLength(3);
    expect(link.sent).toBe(1);
    expect(link.dropped).toBe(0);
    // One accepted request, however many attempts it took.
    expect(link.noInAppFrames).toBe(1);
  });

  it('counts each accepted request whose groups hold no in-app frame in noInAppFrames (CORE-1141)', async () => {
    const link = exporter({ key: KEY, url: intake.url, intervalMs: 3_600_000 });
    expect(link.noInAppFrames).toBe(0);
    link.listener.error?.(errorLine(1));
    link.listener.error?.(errorLine(2, 'saveUser'));
    await link.flush();
    expect(link.noInAppFrames).toBe(1);
    link.listener.error?.(errorLine(3));
    await link.flush();
    expect(link.noInAppFrames).toBe(2);

    // One in-app frame in one of the groups is enough.
    const mapped = errorLine(4);
    link.listener.error?.({
      ...mapped,
      frames: mapped.frames.map((frame) => ({ ...frame, inApp: true, path: 'src/users.ts' })),
    });
    link.listener.error?.(errorLine(5, 'saveUser'));
    await link.flush();
    expect(bodies().at(-1)?.groups).toHaveLength(2);
    expect(link.noInAppFrames).toBe(2);

    // A refused request was not sent.
    intake.respond((res) => {
      res.writeHead(400).end();
    });
    link.listener.error?.(errorLine(6));
    await link.flush();
    expect(link.dropped).toBe(1);
    expect(link.noInAppFrames).toBe(2);
  });

  it('takes a 2xx whose body breaks off as accepted: sent once and counted (CORE-1141)', async () => {
    const link = exporter({ key: KEY, url: intake.url, intervalMs: 3_600_000, backoffMs: 1 });
    intake.respond((res) => {
      res.writeHead(202, { 'content-length': '100' });
      res.write('partial', () => res.destroy());
    });
    link.listener.error?.(errorLine(1));
    await link.flush();
    expect(intake.requests).toHaveLength(1);
    expect(link.sent).toBe(1);
    expect(link.dropped).toBe(0);
    expect(link.noInAppFrames).toBe(1);
  });

  it('with the endpoint down, consume() is not held up and the drop counter rises', async () => {
    // An intake that never answers: anything awaiting the network would hang here.
    intake.respond(() => undefined);
    const errors: Error[] = [];
    const link = exporter({
      key: KEY,
      url: intake.url,
      intervalMs: 10,
      maxQueue: 1,
      retries: 0,
      timeoutMs: 60_000,
      closeTimeoutMs: 50,
      onError: (error) => errors.push(error),
    });
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    collector.subscribe(link.listener);
    async function* records(): AsyncGenerator<unknown> {
      for (let n = 0; n < 2000; n += 1) {
        yield sample(T0 + n * 1000);
        yield errorLine(n);
        // Let the interval fire between batches, so requests queue up behind the stuck one.
        if (n % 200 === 0) await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
    const started = performance.now();
    await collector.consume(Readable.from(records()));
    const elapsed = performance.now() - started;
    expect(intake.requests.length).toBe(1);
    expect(link.sent).toBe(0);
    expect(link.dropped).toBeGreaterThan(0);
    // 2000 samples and errors plus ten 15 ms pauses: well under the 60 s the request waits.
    expect(elapsed).toBeLessThan(30_000);
    await link.close();
    expect(link.dropped).toBe(2000);
    expect(errors.length).toBeLessThanOrEqual(1);
  });

  it('a 401 stops further attempts for the back-off period and is reported once', async () => {
    intake.respond((res) => res.writeHead(401).end());
    const errors: Error[] = [];
    const link = exporter({
      key: KEY,
      url: intake.url,
      intervalMs: 10,
      unauthorizedBackoffMs: 60_000,
      onError: (error) => errors.push(error),
    });
    for (let round = 0; round < 10; round += 1) {
      link.listener.error?.(errorLine(round));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(intake.requests).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/refused \(status 401\)/);
    expect(errors[0]?.message).not.toContain(KEY);
    expect(link.dropped).toBeGreaterThanOrEqual(1);
    await link.close();
    expect(link.dropped).toBe(10);
    expect(intake.requests).toHaveLength(1);
  });

  it('after the back-off period a request is tried again, and a success re-arms the report', async () => {
    intake.respond((res) => res.writeHead(401).end());
    const errors: Error[] = [];
    const link = exporter({
      key: KEY,
      url: intake.url,
      intervalMs: 10,
      unauthorizedBackoffMs: 100,
      onError: (error) => errors.push(error),
    });
    link.listener.error?.(errorLine(1));
    await waitFor(() => intake.requests.length === 1, 5000, 'the refused request');
    intake.respond((res) => res.writeHead(202).end());
    link.listener.error?.(errorLine(2));
    await waitFor(() => link.sent === 1, 5000, 'a request after the back-off');
    expect(errors).toHaveLength(1);
  });
});

describe('without a key', () => {
  it('there is no exporter, and fetch is never called', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    expect(() => createPharnExporter({ key: undefined as unknown as string })).toThrow(/key/);
    expect(() => createPharnExporter({ key: '' })).toThrow(/key/);
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    await collector.consume(Readable.from([sample(T0), errorLine(1), sample(T0 + 1000)]));
    await collector.close();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
