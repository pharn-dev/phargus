import { describe, expect, it } from 'vitest';
import {
  createCommitRequestCounter,
  MAX_REQUEST_COMMITS,
  type CommitRequestCounter,
} from './commit-requests.js';
import { createRequestMeter } from './request-meter.js';

const A = 'aaaaaaa';
const B = 'bbbbbbb';

/**
 * A process of an older agent on `commit`, which counts no requests: each call is one sample line
 * with its cumulative span-drop counter, read into `counter` as the collector does.
 */
function olderAgent(counter: CommitRequestCounter, commit: string): (dropped: number) => void {
  const meter = createRequestMeter((requests, dropped) => {
    counter.add({ commit, requests, dropped });
  });
  return (spans) => {
    meter.sample({ timestamp: 1_700_000_000_000, dropped: { samples: 0, spans } });
  };
}

describe('createCommitRequestCounter (CORE-527)', () => {
  it('adds up requests and drops per commit, in the order first seen, and starts over on take()', () => {
    const counter = createCommitRequestCounter();
    counter.add({ commit: B, requests: 2, dropped: 0 });
    counter.add({ commit: A, requests: 1, dropped: 0 });
    counter.add({ commit: B, requests: 3, dropped: 0 });
    counter.add({ commit: A, requests: 0, dropped: 4 });
    counter.add({ requests: 1, dropped: 0 });
    expect(counter.take()).toEqual([
      { commit: B, requests: 5, dropped: 0 },
      { commit: A, requests: 1, dropped: 4 },
      { requests: 1, dropped: 0 },
    ]);
    expect(counter.take()).toEqual([]);
    counter.add({ commit: A, requests: 7, dropped: 0 });
    expect(counter.take()).toEqual([{ commit: A, requests: 7, dropped: 0 }]);
  });

  it("turns each commit's cumulative span-drop counter into the drops since its previous window", () => {
    const counter = createCommitRequestCounter();
    const sampleA = olderAgent(counter, A);
    const sampleB = olderAgent(counter, B);
    sampleA(0);
    expect(counter.take()).toEqual([]);
    sampleA(5);
    sampleA(12);
    sampleB(3);
    expect(counter.take()).toEqual([
      { commit: A, requests: 0, dropped: 12 },
      { commit: B, requests: 0, dropped: 3 },
    ]);
    // Unchanged counters add nothing; the previous value is kept across take().
    sampleA(12);
    expect(counter.take()).toEqual([]);
    sampleA(20);
    expect(counter.take()).toEqual([{ commit: A, requests: 0, dropped: 8 }]);
  });

  it('reads a counter below the previous one as a new process of the commit, counting from 0', () => {
    const counter = createCommitRequestCounter();
    const sampleA = olderAgent(counter, A);
    sampleA(40);
    counter.take();
    sampleA(6);
    expect(counter.take()).toEqual([{ commit: A, requests: 0, dropped: 6 }]);
  });

  it('keeps its own objects and never passes the largest safe integer', () => {
    const counter = createCommitRequestCounter();
    const added = { commit: A, requests: Number.MAX_SAFE_INTEGER, dropped: 1 };
    counter.add(added);
    counter.add(added);
    expect(counter.take()).toEqual([{ commit: A, requests: Number.MAX_SAFE_INTEGER, dropped: 2 }]);
    expect(added).toEqual({ commit: A, requests: Number.MAX_SAFE_INTEGER, dropped: 1 });
  });

  it(`counts at most ${String(MAX_REQUEST_COMMITS)} commits per interval`, () => {
    const counter = createCommitRequestCounter();
    for (let n = 0; n <= MAX_REQUEST_COMMITS; n += 1) {
      counter.add({ commit: n.toString(16).padStart(7, '0'), requests: 1, dropped: 0 });
    }
    // A commit already counted still adds up when the interval is full.
    counter.add({ commit: '0000000', requests: 1, dropped: 0 });
    counter.add({ commit: 'fffffff', requests: 0, dropped: 1 });
    const taken = counter.take();
    expect(taken).toHaveLength(MAX_REQUEST_COMMITS);
    expect(taken[0]).toEqual({ commit: '0000000', requests: 2, dropped: 0 });
  });
});
