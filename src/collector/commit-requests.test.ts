import { describe, expect, it } from 'vitest';
import type { SpanRecord } from '../agent/span-record.js';
import { createCommitRequestCounter, MAX_REQUEST_COMMITS } from './commit-requests.js';
import type { AggregatedWindow } from './window.js';

const A = 'aaaaaaa';
const B = 'bbbbbbb';

function span(commit?: string): SpanRecord {
  return {
    type: 'span',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: 'b7ad6b7169203331',
    name: 'GET /',
    method: 'GET',
    path: '/',
    statusCode: 200,
    startTimeMs: 1_700_000_000_000,
    durationNs: 1,
    ...(commit === undefined ? {} : { commit }),
  };
}

/** Only the fields the counter reads: the commit and the cumulative span-drop counter. */
function window(droppedSpans: number, commit?: string): AggregatedWindow {
  return {
    dropped: { samples: 0, spans: droppedSpans },
    ...(commit === undefined ? {} : { commit }),
  } as AggregatedWindow;
}

describe('createCommitRequestCounter (CORE-527)', () => {
  it('counts one request per span, per commit, in the order first seen, and starts over on take()', () => {
    const counter = createCommitRequestCounter();
    counter.span(span(B));
    counter.span(span(A));
    counter.span(span(B));
    counter.span(span());
    expect(counter.take()).toEqual([
      { commit: B, requests: 2, dropped: 0 },
      { commit: A, requests: 1, dropped: 0 },
      { requests: 1, dropped: 0 },
    ]);
    expect(counter.take()).toEqual([]);
  });

  it("turns each commit's cumulative span-drop counter into the drops since its previous window", () => {
    const counter = createCommitRequestCounter();
    counter.window(window(0, A));
    expect(counter.take()).toEqual([]);
    counter.window(window(5, A));
    counter.window(window(12, A));
    counter.window(window(3, B));
    expect(counter.take()).toEqual([
      { commit: A, requests: 0, dropped: 12 },
      { commit: B, requests: 0, dropped: 3 },
    ]);
    // Unchanged counters add nothing; the previous value is kept across take().
    counter.window(window(12, A));
    expect(counter.take()).toEqual([]);
    counter.window(window(20, A));
    expect(counter.take()).toEqual([{ commit: A, requests: 0, dropped: 8 }]);
  });

  it('reads a counter below the previous one as a new process of the commit, counting from 0', () => {
    const counter = createCommitRequestCounter();
    counter.window(window(40, A));
    counter.take();
    counter.window(window(6, A));
    expect(counter.take()).toEqual([{ commit: A, requests: 0, dropped: 6 }]);
  });

  it(`counts at most ${String(MAX_REQUEST_COMMITS)} commits per interval`, () => {
    const counter = createCommitRequestCounter();
    for (let n = 0; n <= MAX_REQUEST_COMMITS; n += 1) {
      counter.span(span(n.toString(16).padStart(7, '0')));
    }
    counter.window(window(1, 'fffffff'));
    expect(counter.take()).toHaveLength(MAX_REQUEST_COMMITS);
  });
});
