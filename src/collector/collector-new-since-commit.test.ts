import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { makeSample } from '../../test/support.js';
import type { Alert } from './alert-evaluator.js';
import type { AlertSink } from './alert-sink.js';
import { createCollector, type CollectorOptions } from './collector.js';
import type { CommitRequests } from './commit-requests.js';
import { errorSignature } from './error-signature.js';
import { NEW_SINCE_COMMIT_MIN_REQUESTS, type NewSinceCommitAlert } from './new-since-commit.js';
import { createStdoutSink } from './stdout-sink.js';
import { createWebhookSink } from './webhook-sink.js';

// CORE-528 (LP5.1): an alert when an error signature first appears on a new commit.

const COMMIT_A = 'aaaaaaa1111111111111111111111111111111aa';
const COMMIT_B = 'bbbbbbb2222222222222222222222222222222bb';
const COMMIT_C = 'ccccccc3333333333333333333333333333333cc';
const PID = 4200;
const WINDOW_MS = 1000;
const MESSAGE = 'user 42 at /home/alice/secret.txt';

/** An error line whose signature is set by `fn`, its innermost frame's function name. */
function error(fn: string, timestamp: number): Record<string, unknown> {
  return {
    type: 'error',
    pid: PID,
    timestamp,
    origin: 'handled',
    class: 'TypeError',
    message: MESSAGE,
    frames: [{ file: '/srv/app/dist/handlers.js', line: 10, column: 5, function: fn }],
  };
}

function signatureOf(fn: string): string {
  return errorSignature({
    class: 'TypeError',
    frames: [{ file: '/srv/app/dist/handlers.js', line: 10, column: 5, function: fn }],
  }).signature;
}

let spanCount = 0;
function span(timestamp: number): Record<string, unknown> {
  spanCount += 1;
  return {
    type: 'span',
    traceId: spanCount.toString(16).padStart(32, '0'),
    spanId: spanCount.toString(16).padStart(16, '0'),
    name: 'GET /users',
    method: 'GET',
    path: '/users',
    statusCode: 200,
    startTimeMs: timestamp,
    durationNs: 1_000_000,
  };
}

/**
 * One process's capture on `commit`, from `t0`: `requests` spans and the errors named by `errors`
 * in its first window, then two more windows, so the first one closes after both.
 */
function capture(
  commit: string,
  t0: number,
  errors: readonly string[],
  requests = NEW_SINCE_COMMIT_MIN_REQUESTS,
): unknown[] {
  return [
    { type: 'header', pid: PID, commit },
    makeSample(t0 + 100),
    ...Array.from({ length: requests }, () => span(t0 + 200)),
    ...errors.map((fn) => error(fn, t0 + 300)),
    makeSample(t0 + WINDOW_MS + 100),
    makeSample(t0 + 2 * WINDOW_MS + 100),
  ];
}

function collector(options: Partial<CollectorOptions> = {}) {
  return createCollector({ windowMs: WINDOW_MS, capacity: 64, ...options });
}

function newSince(alerts: readonly Alert[]): NewSinceCommitAlert[] {
  return alerts.filter(
    (alert): alert is NewSinceCommitAlert => 'kind' in alert && alert.kind === 'new-since-commit',
  );
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('a new-since-commit alert', () => {
  it('fires once, with that commit, for an error that starts on the second commit of a replayed capture', async () => {
    const c = collector();
    await c.consume(Readable.from(capture(COMMIT_A, 10_000, ['known'])));
    await c.consume(Readable.from(capture(COMMIT_B, 20_000, ['known', 'fresh', 'fresh'])));
    await c.consume(Readable.from(capture(COMMIT_B, 30_000, ['fresh'])));

    expect(newSince(c.alerts.snapshot())).toEqual([
      {
        kind: 'new-since-commit',
        state: 'firing',
        signature: signatureOf('fresh'),
        class: 'TypeError',
        commit: COMMIT_B,
        previousCommit: COMMIT_A,
        requests: NEW_SINCE_COMMIT_MIN_REQUESTS,
        memory: 'since-start',
        windowStart: 20_000,
        windowEnd: 21_000,
      },
    ]);
  });

  it('does not fire for an error present on both commits', async () => {
    const c = collector();
    await c.consume(Readable.from(capture(COMMIT_A, 10_000, ['known'])));
    await c.consume(Readable.from(capture(COMMIT_B, 20_000, ['known'])));
    expect(c.alerts.snapshot()).toEqual([]);
  });

  it('waits for the minimum number of requests on the new commit', async () => {
    const c = collector();
    await c.consume(Readable.from(capture(COMMIT_A, 10_000, [])));
    await c.consume(
      Readable.from(capture(COMMIT_B, 20_000, ['fresh'], NEW_SINCE_COMMIT_MIN_REQUESTS - 1)),
    );
    expect(c.alerts.snapshot()).toEqual([]);

    await c.consume(Readable.from(capture(COMMIT_B, 30_000, [], 1)));
    expect(newSince(c.alerts.snapshot()).map((a) => [a.commit, a.requests])).toEqual([
      [COMMIT_B, NEW_SINCE_COMMIT_MIN_REQUESTS],
    ]);
  });

  it('counts the requests from the agent’s counter, with no span at all (CORE-1147)', async () => {
    /** `capture` with no spans and the counter on every sample. */
    const counted = (commit: string, t0: number, errors: readonly string[]): unknown[] =>
      capture(commit, t0, errors, 0).map((line) =>
        'eventLoop' in (line as object)
          ? { ...(line as object), requests: NEW_SINCE_COMMIT_MIN_REQUESTS }
          : line,
      );
    const c = collector();
    const added: CommitRequests[] = [];
    c.subscribe({ requests: (value) => added.push(value) });
    await c.consume(Readable.from(counted(COMMIT_A, 10_000, [])));
    await c.consume(Readable.from(counted(COMMIT_B, 20_000, ['fresh'])));
    expect(c.spans.snapshot()).toEqual([]);
    expect(added).toEqual([
      { commit: COMMIT_A, requests: NEW_SINCE_COMMIT_MIN_REQUESTS, dropped: 0 },
      { commit: COMMIT_B, requests: NEW_SINCE_COMMIT_MIN_REQUESTS, dropped: 0 },
    ]);
    expect(newSince(c.alerts.snapshot())).toMatchObject([
      {
        signature: signatureOf('fresh'),
        commit: COMMIT_B,
        requests: NEW_SINCE_COMMIT_MIN_REQUESTS,
      },
    ]);
  });

  it('after a restart without persistence, does not fire for errors known before, and says its memory starts at the restart', async () => {
    const before = collector();
    await before.consume(Readable.from(capture(COMMIT_A, 10_000, ['old'])));
    await before.consume(Readable.from(capture(COMMIT_B, 20_000, ['old', 'known'])));
    expect(newSince(before.alerts.snapshot()).map((a) => a.signature)).toEqual([
      signatureOf('known'),
    ]);

    // The restarted collector forgot commit A and B: commit B is its baseline, so nothing fires.
    const restarted = collector();
    await restarted.consume(Readable.from(capture(COMMIT_B, 30_000, ['old', 'known'])));
    expect(restarted.alerts.snapshot()).toEqual([]);

    // Once it has seen a commit change itself, it fires, and the alert says how far memory reaches.
    await restarted.consume(Readable.from(capture(COMMIT_C, 40_000, ['old', 'known', 'fresh'])));
    expect(newSince(restarted.alerts.snapshot())).toMatchObject([
      {
        signature: signatureOf('fresh'),
        commit: COMMIT_C,
        previousCommit: COMMIT_B,
        memory: 'since-start',
      },
    ]);
  });

  it('with persistence, remembers the previous commit across a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-new-since-commit-'));
    dirs.push(dir);
    const persist = { path: join(dir, 'windows.ndjson'), maxBytes: 1_000_000 };

    const before = collector({ persist });
    await before.consume(Readable.from(capture(COMMIT_A, 10_000, ['known'])));
    await before.close();

    const restarted = collector({ persist });
    await restarted.consume(Readable.from(capture(COMMIT_B, 20_000, ['known', 'fresh'])));
    await restarted.close();
    expect(newSince(restarted.alerts.snapshot())).toMatchObject([
      {
        signature: signatureOf('fresh'),
        commit: COMMIT_B,
        previousCommit: COMMIT_A,
        memory: 'persisted',
      },
    ]);
  });

  describe('with other processes on the stream (CORE-1127)', () => {
    const OTHER_PID = PID + 1;
    const counted = (pid: number, timestamp: number, requests: number): unknown => ({
      ...makeSample(timestamp),
      pid,
      requests,
    });
    const by = (pid: number, line: Record<string, unknown>): unknown => ({ ...line, pid });

    it('requests and errors of a process on the same commit count towards the followed one’s', async () => {
      const c = collector();
      await c.consume(Readable.from(capture(COMMIT_A, 10_000, ['known'])));
      await c.consume(
        Readable.from([
          { type: 'header', pid: PID, commit: COMMIT_B },
          { type: 'header', pid: OTHER_PID, commit: COMMIT_B },
          counted(PID, 20_100, 40),
          counted(OTHER_PID, 20_200, NEW_SINCE_COMMIT_MIN_REQUESTS - 40),
          by(OTHER_PID, error('fresh', 20_300)),
          counted(PID, 21_100, 40),
        ]),
      );
      expect(newSince(c.alerts.snapshot())).toMatchObject([
        {
          signature: signatureOf('fresh'),
          commit: COMMIT_B,
          previousCommit: COMMIT_A,
          requests: NEW_SINCE_COMMIT_MIN_REQUESTS,
        },
      ]);
    });

    it('a process on another commit raises nothing and does not start the memory over', async () => {
      const c = collector();
      await c.consume(Readable.from(capture(COMMIT_A, 10_000, ['known'])));
      // A rolling restart: the followed process is on B, the other one moves on to C between its lines.
      await c.consume(
        Readable.from([
          { type: 'header', pid: PID, commit: COMMIT_B },
          { type: 'header', pid: OTHER_PID, commit: COMMIT_C },
          counted(PID, 20_100, NEW_SINCE_COMMIT_MIN_REQUESTS - 1),
          counted(OTHER_PID, 20_200, 5 * NEW_SINCE_COMMIT_MIN_REQUESTS),
          by(OTHER_PID, error('only-on-c', 20_300)),
          error('fresh', 20_400),
          counted(PID, 20_500, NEW_SINCE_COMMIT_MIN_REQUESTS),
          counted(PID, 21_100, NEW_SINCE_COMMIT_MIN_REQUESTS),
        ]),
      );
      expect(newSince(c.alerts.snapshot())).toMatchObject([
        {
          signature: signatureOf('fresh'),
          commit: COMMIT_B,
          previousCommit: COMMIT_A,
          requests: NEW_SINCE_COMMIT_MIN_REQUESTS,
        },
      ]);
    });

    it('an error restored from a window of another commit is not remembered on the window’s', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-new-since-commit-'));
      dirs.push(dir);
      const persist = { path: join(dir, 'windows.ndjson'), maxBytes: 1_000_000 };

      const before = collector({ persist });
      await before.consume(
        Readable.from([
          ...capture(COMMIT_A, 10_000, ['known']),
          { type: 'header', pid: OTHER_PID, commit: COMMIT_B },
          by(OTHER_PID, error('fresh', 12_200)),
        ]),
      );
      await before.close();
      const [last] = before.windows.snapshot().slice(-1);
      expect([last?.commit, last?.errors?.items[0]?.commit]).toEqual([COMMIT_A, COMMIT_B]);

      // On B it is new: the restored window lists it, but as B's error, not as one A had too.
      const restarted = collector({ persist });
      await restarted.consume(Readable.from(capture(COMMIT_B, 20_000, ['known', 'fresh'])));
      await restarted.close();
      expect(newSince(restarted.alerts.snapshot()).map((a) => a.signature)).toEqual([
        signatureOf('fresh'),
      ]);
    });

    it('an error restored from a process that named no commit is not remembered on the window’s', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'pharn-node-diagnostics-new-since-commit-'));
      dirs.push(dir);
      const persist = { path: join(dir, 'windows.ndjson'), maxBytes: 1_000_000 };

      const before = collector({ persist });
      await before.consume(
        Readable.from([
          ...capture(COMMIT_A, 10_000, ['known']),
          // This process wrote no header line.
          by(OTHER_PID, error('fresh', 12_200)),
        ]),
      );
      await before.close();
      const [last] = before.windows.snapshot().slice(-1);
      expect(last?.commit).toBe(COMMIT_A);
      expect(last?.errors?.items.map((item) => item.commit)).toEqual([undefined]);

      const restarted = collector({ persist });
      await restarted.consume(Readable.from(capture(COMMIT_B, 20_000, ['known', 'fresh'])));
      await restarted.close();
      expect(newSince(restarted.alerts.snapshot()).map((a) => a.signature)).toEqual([
        signatureOf('fresh'),
      ]);
    });
  });

  it('carries no message and no path, and goes through every sink, the webhook included', async () => {
    const bodies: string[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('utf8'));
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(chunk.toString('utf8'));
        callback();
      },
    });
    const sinks: AlertSink[] = [
      createStdoutSink({ stream }),
      createWebhookSink({ url: `http://127.0.0.1:${String(port)}/alerts` }),
    ];
    // In-app frames with a repository path, as a collector with a repository root sees them.
    const c = collector({
      sinks,
      symbolizeErrorFrames: (frames) =>
        Promise.resolve(frames.map((f) => ({ ...f, inApp: true, path: 'src/secret/handlers.ts' }))),
    });
    try {
      await c.consume(Readable.from(capture(COMMIT_A, 10_000, [])));
      await c.consume(Readable.from(capture(COMMIT_B, 20_000, ['fresh'])));
      await c.close();
    } finally {
      server.close();
    }

    const [alert] = newSince(c.alerts.snapshot());
    expect(alert?.commit).toBe(COMMIT_B);
    expect(Object.keys(alert ?? {}).sort()).toEqual([
      'class',
      'commit',
      'kind',
      'memory',
      'previousCommit',
      'requests',
      'signature',
      'state',
      'windowEnd',
      'windowStart',
    ]);
    for (const text of [JSON.stringify(alert), ...lines, ...bodies]) {
      expect(text).not.toContain('secret');
      expect(text).not.toContain('handlers');
    }
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([alert]);
    expect(bodies.map((body) => JSON.parse(body) as unknown)).toEqual([alert]);
  });
});
