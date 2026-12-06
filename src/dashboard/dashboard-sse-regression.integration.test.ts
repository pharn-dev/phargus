import { get, type ClientRequest, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createCollector } from '../collector/index.js';
import { createDashboardServer, type DashboardServer } from './index.js';
import { waitFor } from '../../test/support.js';

// CORE-529: the dashboard's event stream carries the collector's commit comparison, live and in
// the replay a new client gets.

const OLD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const NEW = 'fa1eade47b73733d6312d5abfad33ce9e4068081';
const WINDOW_MS = 1000;

function run(commit: string, pid: number, start: number, windows: number): unknown[] {
  const lines: unknown[] = [{ type: 'header', pid, commit }];
  for (let i = 0; i < windows; i += 1) {
    lines.push({
      timestamp: start + i * WINDOW_MS,
      eventLoop: { min: 0, max: 4, mean: 2, p50: 2, p99: 4 },
      memory: { heapUsed: 100, heapTotal: 200, rss: 1000, external: 0, arrayBuffers: 0 },
      gc: { count: 1, totalPause: 3, maxPause: 3 },
      backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
      dropped: { samples: 0, spans: 0 },
      pid,
    });
  }
  return lines;
}

function regressionEvents(raw: string): unknown[] {
  return raw
    .split('\n\n')
    .filter((block) => block.startsWith('event: regression\n'))
    .map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 6)) as unknown);
}

async function open(port: number, requests: ClientRequest[]): Promise<{ body: () => string }> {
  let body = '';
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = get(`http://127.0.0.1:${String(port)}/events`, resolve);
    requests.push(request);
    request.on('error', reject);
  });
  expect(response.statusCode).toBe(200);
  response.setEncoding('utf8');
  response.on('data', (chunk: string) => {
    body += chunk;
  });
  return { body: () => body };
}

describe('dashboard SSE commit comparison', () => {
  it('sends each report live and replays the latest to a new client', async () => {
    const collector = createCollector({ windowMs: WINDOW_MS, capacity: 300 });
    const requests: ClientRequest[] = [];
    let server: DashboardServer | undefined;
    try {
      server = await createDashboardServer({ collector, host: '127.0.0.1', port: 0 });
      const live = await open(server.port, requests);
      const start = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS - 600_000;
      await collector.consume(Readable.from(run(OLD, 4100, start, 3)));
      await collector.consume(Readable.from(run(NEW, 4200, start + 10 * WINDOW_MS, 3)));
      const latest = collector.regression;
      expect(latest?.comparisons[0]).toMatchObject({
        verdict: 'not-enough-data',
        previous: { commit: OLD },
        current: { commit: NEW },
      });
      await waitFor(
        () => JSON.stringify(regressionEvents(live.body()).at(-1)) === JSON.stringify(latest),
        4_000,
        'the live report',
      );

      const late = await open(server.port, requests);
      await waitFor(() => late.body().includes('event: window'), 4_000, 'the replay');
      expect(regressionEvents(late.body())).toEqual([latest]);
    } finally {
      for (const request of requests) request.destroy();
      await server?.close();
      await collector.close();
    }
  });
});
