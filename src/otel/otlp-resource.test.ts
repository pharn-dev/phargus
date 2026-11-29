import { describe, expect, it } from 'vitest';
import type { AggregatedWindow, SpanRecord } from '../collector/index.js';
import { toOtlpMetrics } from './otlp-metrics.js';
import { REVISION_ATTRIBUTE, revisionAttributes } from './otlp-resource.js';
import type { OtlpKeyValue } from './otlp-types.js';
import { toOtlpTraces } from './otlp-traces.js';

const SHA = 'fa1eade47b73733d6312d5abfad33ce9e4068081';
const OTHER = 'abcdef1';

function window(commit?: string): AggregatedWindow {
  return {
    start: 1_700_000_000_000,
    end: 1_700_000_001_000,
    count: 1,
    late: 0,
    eventLoop: { max: 1, p99: 1, mean: 1 },
    memory: { heapUsedLast: 1, heapUsedMax: 1, rssLast: 1, rssMax: 1 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
    dropped: { samples: 0, spans: 0 },
    ...(commit === undefined ? {} : { commit }),
  };
}

function span(commit?: string): SpanRecord {
  return {
    type: 'span',
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'GET /',
    method: 'GET',
    path: '/',
    statusCode: 200,
    startTimeMs: 1_700_000_000_000,
    durationNs: 1000,
    ...(commit === undefined ? {} : { commit }),
  };
}

function revisionOf(attributes: OtlpKeyValue[]): unknown {
  return attributes.find((a) => a.key === REVISION_ATTRIBUTE)?.value;
}

describe('the OTLP resource names the commit', () => {
  it('uses the semantic-convention attribute vcs.ref.head.revision', () => {
    expect(REVISION_ATTRIBUTE).toBe('vcs.ref.head.revision');
  });

  it('on metrics and traces whose items all carry one commit', () => {
    const metrics = toOtlpMetrics([window(SHA), window(SHA)]);
    expect(revisionOf(metrics.resourceMetrics[0].resource.attributes)).toEqual({
      stringValue: SHA,
    });
    const traces = toOtlpTraces([span(SHA)]);
    expect(revisionOf(traces.resourceSpans[0].resource.attributes)).toEqual({
      stringValue: SHA,
    });
  });

  it('not at all with no commit, or with items from different commits', () => {
    expect(revisionAttributes([])).toEqual([]);
    expect(revisionAttributes([window()])).toEqual([]);
    expect(revisionAttributes([window(SHA), window(OTHER)])).toEqual([]);
    expect(revisionAttributes([span(SHA), span()])).toEqual([]);
    const metrics = toOtlpMetrics(window());
    expect(metrics.resourceMetrics[0].resource.attributes.map((a) => a.key)).toEqual([
      'service.name',
      'service.instance.id',
      'host.name',
      'process.pid',
    ]);
    expect(toOtlpTraces(span()).resourceSpans[0].resource.attributes).toHaveLength(1);
  });
});
