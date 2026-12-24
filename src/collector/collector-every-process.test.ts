import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSample } from '../../test/support.js';
import { createCollector } from './collector.js';
import type { CommitRequests } from './commit-requests.js';
import type { IgnoredReason } from './record-guard.js';

// CORE-1127: a stream with several processes (a cluster). Windows and spans follow one of them;
// errors and request counts are kept from every one, each on its own process's commit.

const FOLLOWED = 7;
const WORKER = 8;
const COMMIT_A = 'aaaaaaa';
const COMMIT_B = 'bbbbbbb';
const T0 = 1_700_000_000_000;

function header(pid: number, commit?: string): unknown {
  return { type: 'header', pid, ...(commit === undefined ? {} : { commit }) };
}

function error(pid: number, name: string): unknown {
  return { type: 'error', pid, timestamp: T0, origin: 'uncaught', class: name, frames: [] };
}

function sample(pid: number, timestamp: number, requests: number): unknown {
  return { ...makeSample(timestamp), pid, requests, dropped: { samples: 0, spans: 0 } };
}

function span(pid: number, startTimeMs: number): unknown {
  return {
    type: 'span',
    pid,
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'GET /',
    method: 'GET',
    path: '/',
    statusCode: 200,
    startTimeMs,
    durationNs: 1,
  };
}

/** Everything one run hands to a listener, and why it skipped what it skipped. */
async function collect(records: unknown[]) {
  const errors: Array<[number, string, string | undefined]> = [];
  const requests: CommitRequests[] = [];
  const reasons: IgnoredReason[] = [];
  const collector = createCollector({
    windowMs: 1000,
    capacity: 10,
    onIgnored: (_record, reason) => reasons.push(reason),
  });
  collector.subscribe({
    error: (e) => errors.push([e.pid, e.class, e.commit]),
    requests: (added) => requests.push(added),
  });
  await collector.consume(Readable.from(records));
  return { collector, errors, requests, reasons };
}

beforeEach(() => {
  vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('errors and requests of every process on a stream', () => {
  it('each error carries the commit of the process that wrote it, in the listener and in the window', async () => {
    const { collector, errors, reasons } = await collect([
      header(FOLLOWED, COMMIT_A),
      header(WORKER, COMMIT_B),
      header(9),
      sample(FOLLOWED, T0, 0),
      error(WORKER, 'B'),
      error(FOLLOWED, 'A'),
      error(9, 'None'),
      // Never wrote a header line.
      error(10, 'Unknown'),
    ]);
    expect(errors).toEqual([
      [WORKER, 'B', COMMIT_B],
      [FOLLOWED, 'A', COMMIT_A],
      [9, 'None', undefined],
      [10, 'Unknown', undefined],
    ]);
    const [window] = collector.windows.snapshot();
    expect(window?.commit).toBe(COMMIT_A);
    expect(window?.errors?.items.map((item) => [item.class, item.commit])).toEqual([
      ['B', COMMIT_B],
      ['A', COMMIT_A],
      ['None', undefined],
      ['Unknown', undefined],
    ]);
    expect(reasons).toEqual([]);
  });

  it('an error before a header line with the same pid keeps the old commit', async () => {
    for (const pid of [FOLLOWED, WORKER]) {
      const { errors } = await collect([
        sample(FOLLOWED, T0, 0),
        header(pid, COMMIT_A),
        error(pid, 'Before'),
        header(pid, COMMIT_B),
        error(pid, 'After'),
      ]);
      expect(errors).toEqual([
        [pid, 'Before', COMMIT_A],
        [pid, 'After', COMMIT_B],
      ]);
    }
  });

  it('counts every process’s requests on its own commit, while its samples and spans are still skipped', async () => {
    const { collector, requests, reasons } = await collect([
      header(FOLLOWED, COMMIT_A),
      header(WORKER, COMMIT_B),
      sample(FOLLOWED, T0, 5),
      sample(WORKER, T0, 7),
      sample(WORKER, T0 + 100, 9),
      // Its request started after the worker's last sample: the last span of a clean exit.
      span(WORKER, T0 + 200),
      span(FOLLOWED, T0 + 200),
    ]);
    expect(requests).toEqual([
      { commit: COMMIT_A, requests: 5, dropped: 0 },
      { commit: COMMIT_B, requests: 7, dropped: 0 },
      { commit: COMMIT_B, requests: 2, dropped: 0 },
      { commit: COMMIT_B, requests: 1, dropped: 0 },
      { commit: COMMIT_A, requests: 1, dropped: 0 },
    ]);
    expect(collector.windows.snapshot().map((window) => window.count)).toEqual([1]);
    expect(collector.spans.snapshot().map((kept) => kept.pid)).toEqual([FOLLOWED]);
    expect(reasons).toEqual(['other-process', 'other-process', 'other-process']);
    expect(process.emitWarning).toHaveBeenCalledTimes(1);
  });
});
