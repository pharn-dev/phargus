import { describe, expect, it } from 'vitest';
import { createRequestMeter } from './request-meter.js';

/** A meter and every `add` call it made, as `[requests, dropped]`. */
function meter() {
  const added: [number, number][] = [];
  return {
    added,
    meter: createRequestMeter((requests, dropped) => added.push([requests, dropped])),
  };
}

/** The fields the meter reads of a sample line taken at `timestamp`. */
function sample(timestamp: number, requests: unknown, droppedSpans = 0): Record<string, unknown> {
  return { timestamp, requests, dropped: { samples: 0, spans: droppedSpans } };
}

/** A sample line of an agent without the counter. */
function oldSample(droppedSpans: number): Record<string, unknown> {
  return { timestamp: 100, dropped: { samples: 0, spans: droppedSpans } };
}

/** `count` spans of requests that started at `startTimeMs`. */
function spans(target: { span(at: number): void }, count: number, startTimeMs: number): void {
  for (let n = 0; n < count; n += 1) target.span(startTimeMs);
}

function total(added: readonly [number, number][]): [number, number] {
  return added.reduce<[number, number]>(([r, d], [a, b]) => [r + a, d + b], [0, 0]);
}

describe('createRequestMeter (CORE-1147)', () => {
  it('after a header line, counts the first value in full, then each increase once, and nothing when it stands still', () => {
    const { added, meter: m } = meter();
    m.header();
    m.sample(sample(100, 5));
    m.sample(sample(200, 5));
    m.sample(sample(300, 12));
    expect(added).toEqual([
      [5, 0],
      [7, 0],
    ]);
  });

  it('without a header line, starts at the first counter and counts only the spans read before it', () => {
    const { added, meter: m } = meter();
    spans(m, 2, 90);
    m.sample(sample(100, 1000));
    spans(m, 3, 95);
    expect(added).toEqual([
      [1, 0],
      [1, 0],
    ]);
    m.sample(sample(200, 1004));
    expect(added.slice(2)).toEqual([[4, 0]]);
  });

  it('counts the spans of an older agent before its first sample, without a header line', () => {
    const { added, meter: m } = meter();
    spans(m, 2, 90);
    m.sample(oldSample(3));
    expect(added).toEqual([
      [1, 0],
      [1, 0],
      [0, 3],
    ]);
  });

  it('starts over at a header line, also when the new counters are above the old ones', () => {
    const { added, meter: m } = meter();
    m.header();
    m.sample(sample(100, 5));
    m.header();
    m.sample(sample(200, 9));
    m.header();
    m.sample(oldSample(5));
    m.header();
    m.sample(oldSample(12));
    expect(added).toEqual([
      [5, 0],
      [9, 0],
      [0, 5],
      [0, 12],
    ]);
  });

  it('does not count the spans of requests the counter already reported', () => {
    const { added, meter: m } = meter();
    m.header();
    m.sample(sample(100, 3));
    // Started in the sample's own millisecond: read as before it, so never counted twice.
    spans(m, 3, 100);
    m.sample(sample(200, 5));
    spans(m, 2, 150);
    expect(added).toEqual([
      [3, 0],
      [2, 0],
    ]);
  });

  it('does not count spans that came before the first sample twice', () => {
    const { added, meter: m } = meter();
    m.header();
    spans(m, 2, 50);
    m.sample(sample(100, 5));
    expect(added).toEqual([
      [1, 0],
      [1, 0],
      [3, 0],
    ]);
  });

  it('counts the spans of requests that started after the last sample, also when earlier ones were dropped', () => {
    const { added, meter: m } = meter();
    m.header();
    m.sample(sample(100, 40, 30));
    spans(m, 10, 90);
    spans(m, 2, 101);
    expect(added).toEqual([
      [40, 0],
      [1, 0],
      [1, 0],
    ]);
    // The process went on: the next increase leaves those two out.
    m.sample(sample(200, 45, 30));
    expect(total(added)).toEqual([45, 0]);
  });

  it('reads a lower counter as a new process that counts from 0', () => {
    const { added, meter: m } = meter();
    m.header();
    m.sample(sample(100, 40));
    spans(m, 40, 90);
    m.sample(sample(200, 6));
    spans(m, 6, 150);
    spans(m, 2, 201);
    expect(added.slice(0, 2)).toEqual([
      [40, 0],
      [6, 0],
    ]);
    expect(total(added)).toEqual([48, 0]);
  });

  it('makes up for a request counted twice because the clock was set back', () => {
    const { added, meter: m } = meter();
    m.header();
    m.sample(sample(400, 9));
    // A request started at 500, then the clock was set back: this counter includes it.
    m.sample(sample(100, 10));
    spans(m, 1, 500);
    expect(total(added)).toEqual([11, 0]);
    // A request that started after the latest sample still counts by its span.
    spans(m, 1, 150);
    expect(total(added)).toEqual([12, 0]);
    m.sample(sample(200, 11));
    expect(total(added)).toEqual([12, 0]);
    m.sample(sample(300, 13));
    expect(total(added)).toEqual([13, 0]);
  });

  it('counts spans and dropped spans of an older agent, a lower drop counter from 0', () => {
    const { added, meter: m } = meter();
    m.sample(oldSample(0));
    spans(m, 2, 90);
    m.sample(oldSample(5));
    m.sample(oldSample(5));
    m.sample(oldSample(12));
    m.sample(oldSample(3));
    m.sample({});
    m.sample({ dropped: null });
    expect(added).toEqual([
      [1, 0],
      [1, 0],
      [0, 5],
      [0, 7],
      [0, 3],
    ]);
  });

  it('ignores dropped spans once the agent has a counter, also on a line without a usable one', () => {
    const { added, meter: m } = meter();
    m.header();
    m.sample(sample(100, 10, 6));
    m.sample(sample(200, 'bad', 9));
    m.sample(oldSample(20));
    expect(added).toEqual([[10, 0]]);
  });

  for (const bad of [-1, 1.5, '5', null, Number.MAX_SAFE_INTEGER + 1]) {
    it(`reads requests: ${JSON.stringify(bad)} as absent; the next good line catches up`, () => {
      const { added, meter: m } = meter();
      m.header();
      m.sample(sample(100, 2));
      m.sample(sample(200, bad));
      // Counted on its own, and not again by the next good line.
      spans(m, 1, 150);
      m.sample(sample(300, 7));
      expect(added).toEqual([
        [2, 0],
        [1, 0],
        [4, 0],
      ]);
    });
  }
});
