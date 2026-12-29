import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { makeSample } from '../../test/support.js';
import { createCollector, type Collector } from './collector.js';
import type { CommitRequests } from './commit-requests.js';

// CORE-1147: the requests consume() counts from a process it joined late, one restarted with the same
// pid (a container's pid 1), and one that exited after its last sample.

const A = 'aaaaaaa';
const B = 'bbbbbbb';

function header(commit?: string): unknown {
  return { type: 'header', pid: 1, ...(commit === undefined ? {} : { commit }) };
}

function sample(timestamp: number, requests: number, droppedSpans = 0): unknown {
  const dropped = { samples: 0, spans: droppedSpans };
  return { ...makeSample(timestamp), pid: 1, requests, dropped };
}

function span(startTimeMs: number): unknown {
  return {
    type: 'span',
    pid: 1,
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

/** What one `consume()` of `lines` passes to the `requests` listener. */
async function requestsOf(collector: Collector, lines: unknown[]): Promise<CommitRequests[]> {
  const added: CommitRequests[] = [];
  const unsubscribe = collector.subscribe({ requests: (value) => added.push(value) });
  await collector.consume(Readable.from(lines));
  unsubscribe();
  return added;
}

describe('requests counted by consume() (CORE-1147)', () => {
  it('a run that joins a running process counts from its first sample, not since the agent started', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    expect(await requestsOf(collector, [header(A), sample(1000, 900)])).toEqual([
      { commit: A, requests: 900, dropped: 0 },
    ]);
    // The same process, read again from partway: a restarted `tail -f file | pharn-node-diagnostics serve`.
    // Of the requests before its first sample, only the one whose span was read counts.
    expect(
      await requestsOf(collector, [span(1500), sample(2000, 910), span(1900), sample(3000, 915)]),
    ).toEqual([
      { requests: 1, dropped: 0 },
      { requests: 5, dropped: 0 },
    ]);
  });

  it('a process that names no commit counts from its header line too', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    expect(await requestsOf(collector, [header(), sample(1000, 900)])).toEqual([
      { requests: 900, dropped: 0 },
    ]);
  });

  it('a restart with the same pid counts from 0 on the new commit, also above the old counter', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    expect(
      await requestsOf(collector, [
        header(A),
        sample(1000, 10),
        span(1500),
        header(B),
        sample(2000, 25),
        sample(3000, 30),
      ]),
    ).toEqual([
      { commit: A, requests: 10, dropped: 0 },
      { commit: A, requests: 1, dropped: 0 },
      { commit: B, requests: 25, dropped: 0 },
      { commit: B, requests: 5, dropped: 0 },
    ]);
  });

  it('a clean exit’s spans count when their requests started after the last sample, also after drops', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    expect(
      await requestsOf(collector, [
        header(A),
        sample(1000, 100, 98),
        span(900),
        span(1000),
        span(1001),
        span(1200),
      ]),
    ).toEqual([
      { commit: A, requests: 100, dropped: 0 },
      { commit: A, requests: 1, dropped: 0 },
      { commit: A, requests: 1, dropped: 0 },
    ]);
  });

  it('spans of outgoing requests are kept, and are not requests, from any process (CORE-1134)', async () => {
    const client = (startTimeMs: number, pid: number): unknown => ({
      ...(span(startTimeMs) as object),
      pid,
      kind: 'client',
    });
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    expect(
      await requestsOf(collector, [
        header(A),
        client(500, 1),
        sample(1000, 3),
        client(1500, 1),
        client(1500, 2),
        span(1500),
      ]),
    ).toEqual([
      { commit: A, requests: 3, dropped: 0 },
      { commit: A, requests: 1, dropped: 0 },
    ]);
    expect(collector.spans.snapshot().map(({ kind }) => kind)).toEqual([
      'client',
      'client',
      undefined,
    ]);
  });
});
