import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { requestCount, startRequestCounter, stopRequestCounter } from './request-counter.js';

afterEach(() => {
  stopRequestCounter();
});

async function serve(requests: number): Promise<void> {
  const server = createServer((_req, res) => res.end('ok'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  for (let i = 0; i < requests; i += 1) {
    await new Promise<void>((resolve, reject) => {
      get({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    });
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('the request counter (CORE-1147)', () => {
  it('counts each request once when started twice, and none before the start or after the stop', async () => {
    await serve(2);
    expect(requestCount()).toBe(0);
    startRequestCounter();
    startRequestCounter();
    await serve(3);
    expect(requestCount()).toBe(3);
    stopRequestCounter();
    await serve(2);
    expect(requestCount()).toBe(3);
  });
});
