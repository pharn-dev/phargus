import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  openEvents,
  parseSse,
  sleep,
  waitFor,
  type SseConnection,
} from '../../test/support.js';
import { createCollector } from '../collector/index.js';
import { createDashboardServer } from './index.js';

// CORE-1141: the event stream carries the pharn.dev link's noInAppFrames count once it is above 0,
// with each heartbeat and in a new client's replay, and nothing about the link otherwise.

afterAll(cleanup, 60_000);

function pharnEvents(connection: SseConnection): unknown[] {
  return parseSse(connection.body())
    .filter(({ event }) => event === 'pharn')
    .map(({ data }) => JSON.parse(data.join('\n')) as unknown);
}

function heartbeats(connection: SseConnection): number {
  return connection.body().split(':heartbeat').length - 1;
}

describe('dashboard SSE pharn.dev link status', () => {
  it('sends the count with a heartbeat and in the replay, and nothing while it is 0', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    const pharn = { noInAppFrames: 0 };
    const server = await createDashboardServer({
      collector,
      host: '127.0.0.1',
      port: 0,
      heartbeatMs: 20,
      pharn,
    });
    try {
      const live = await openEvents(server.port);
      await waitFor(() => heartbeats(live) >= 3, 5000, 'three heartbeats');
      expect(pharnEvents(live)).toEqual([]);

      pharn.noInAppFrames = 2;
      await waitFor(() => pharnEvents(live).length > 0, 5000, 'the live count');
      expect(pharnEvents(live)[0]).toEqual({ noInAppFrames: 2 });
      expect(server.droppedEvents).toBe(0);
    } finally {
      await server.close();
      await collector.close();
    }
  });

  it('replays the count to a new client without waiting for a heartbeat', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    const server = await createDashboardServer({
      collector,
      host: '127.0.0.1',
      port: 0,
      heartbeatMs: 3_600_000,
      pharn: { noInAppFrames: 1 },
    });
    try {
      const client = await openEvents(server.port);
      await waitFor(() => pharnEvents(client).length > 0, 5000, 'the replayed count');
      await sleep(50);
      expect(pharnEvents(client)).toEqual([{ noInAppFrames: 1 }]);
    } finally {
      await server.close();
      await collector.close();
    }
  });

  it('without the option, sends heartbeats only', async () => {
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    const server = await createDashboardServer({
      collector,
      host: '127.0.0.1',
      port: 0,
      heartbeatMs: 20,
    });
    try {
      const client = await openEvents(server.port);
      await waitFor(() => heartbeats(client) >= 3, 5000, 'three heartbeats');
      expect(client.body()).not.toContain('event:');
    } finally {
      await server.close();
      await collector.close();
    }
  });
});
