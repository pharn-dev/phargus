import { afterEach, beforeEach, expect, it } from 'vitest';
import type { AggregatedWindow, SpanRecord } from '../collector/index.js';
import { startIntake, type Intake } from '../pharn/fixtures/intake.js';
import { USER_AGENT } from '../shared/sdk.js';
import { createOtlpMetricsExporter, createOtlpTraceExporter } from './index.js';

// CORE-1131: an OTLP request names the Pharn Node Diagnostics and Node.js versions, unless `headers` sets another
// user agent.

const SPAN: SpanRecord = {
  type: 'span',
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  name: 'GET /users',
  method: 'GET',
  path: '/users',
  statusCode: 200,
  startTimeMs: 1_700_000_000_000,
  durationNs: 1000,
};

const WINDOW: AggregatedWindow = {
  start: 0,
  end: 1000,
  count: 1,
  late: 0,
  eventLoop: { max: 1, p99: 1, mean: 1 },
  memory: { heapUsedLast: 1, heapUsedMax: 1, rssLast: 1, rssMax: 1 },
  gc: { count: 0, totalPause: 0, maxPause: 0 },
  backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
  dropped: { samples: 0, spans: 0 },
};

let intake: Intake;
beforeEach(async () => {
  intake = await startIntake();
});
afterEach(async () => {
  await intake.close();
});

/** The user agents the intake received from one trace and one metrics exporter. */
async function userAgents(headers: Record<string, string> = {}): Promise<unknown[]> {
  const traces = createOtlpTraceExporter({ url: intake.url, headers });
  const metrics = createOtlpMetricsExporter({ url: intake.url, headers });
  traces.export(SPAN);
  metrics.export(WINDOW);
  await Promise.all([traces.close(), metrics.close()]);
  return intake.requests.map((request) => request.headers['user-agent']);
}

it('both exporters send pharn-node-diagnostics/<version> node/<version> and nothing else', async () => {
  expect(USER_AGENT).toMatch(/^pharn-node-diagnostics\/\d+\.\d+\.\d+ node\/\d+\.\d+\.\d+$/);
  expect(await userAgents()).toEqual([USER_AGENT, USER_AGENT]);
});

it('a user agent in headers replaces it, whatever its case', async () => {
  expect(await userAgents({ 'User-Agent': 'mine/1' })).toEqual(['mine/1', 'mine/1']);
});
