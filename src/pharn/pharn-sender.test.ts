import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startIntake, type Intake } from './fixtures/intake.js';
import { USER_AGENT } from '../shared/sdk.js';
import { buildPharnPayload, type PharnPayload } from './payload.js';
import { createPharnSender, DEFAULT_PHARN_URL } from './sender.js';

// CORE-524: HTTPS only, except loopback for tests; a redirect is not followed; the key goes in a
// header and never in the URL, a log line or an error; a URL with userinfo is refused.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'sender'].join('-');

const PAYLOAD = buildPharnPayload([
  {
    error: { class: 'Error', origin: 'uncaught', frames: [] },
    count: 1,
    firstSeen: 1,
    lastSeen: 1,
  },
]) as PharnPayload;

/** Where the process is marked as having a key (`src/shared/pharn-key.ts`). */
const KEY_MARK = Symbol.for('pharn-node-diagnostics.pharnKey');

let intake: Intake;
beforeEach(async () => {
  Reflect.deleteProperty(globalThis, KEY_MARK);
  intake = await startIntake();
});
afterEach(async () => {
  await intake.close();
});

describe('createPharnSender', () => {
  it('defaults to the pharn.dev intake over https', () => {
    expect(DEFAULT_PHARN_URL).toBe('https://pharn.dev/api/v1/errors');
    expect(createPharnSender({ key: KEY }).origin).toBe('https://pharn.dev');
  });

  it('refuses http to a host that is not loopback, and accepts loopback', () => {
    expect(() => createPharnSender({ key: KEY, url: 'http://pharn.dev/api/v1/errors' })).toThrow(
      /https/,
    );
    expect(() => createPharnSender({ key: KEY, url: 'ftp://127.0.0.1/' })).toThrow(/https/);
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      expect(createPharnSender({ key: KEY, url: `http://${host}:9/x` }).origin).toContain(host);
    }
  });

  it('refuses a URL with a username or password, without quoting it', () => {
    let message = '';
    try {
      createPharnSender({ key: KEY, url: 'https://user:s3cret@pharn.dev/api/v1/errors' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/credentials/);
    expect(message).not.toContain('s3cret');
  });

  it('refuses an empty key or one that cannot be a header, without quoting it', () => {
    expect(() => createPharnSender({ key: '' })).toThrow(/key/);
    let message = '';
    try {
      createPharnSender({ key: 'bad key\nInjected: 1' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/key/);
    expect(message).not.toContain('Injected');
  });

  it('marks the process as having a key once its options are accepted, not before', () => {
    expect(() => createPharnSender({ key: '' })).toThrow(/key/);
    expect(() => createPharnSender({ key: KEY, url: 'ftp://127.0.0.1/' })).toThrow(/https/);
    expect(Object.hasOwn(globalThis, KEY_MARK)).toBe(false);
    createPharnSender({ key: KEY });
    expect(Object.hasOwn(globalThis, KEY_MARK)).toBe(true);
  });

  it('sends the key as a Bearer header, never in the URL, and the body as JSON', async () => {
    const result = await createPharnSender({ key: KEY, url: intake.url }).send(PAYLOAD);
    expect(result).toEqual({ ok: true, status: 202 });
    const [request] = intake.requests;
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/api/v1/errors');
    expect(request?.url).not.toContain(KEY);
    expect(request?.headers['authorization']).toBe(`Bearer ${KEY}`);
    expect(request?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(request?.body ?? '')).toEqual(PAYLOAD);
  });

  it('names the Pharn Node Diagnostics and Node.js versions as its user agent, and sends the body uncompressed', async () => {
    await createPharnSender({ key: KEY, url: intake.url }).send(PAYLOAD);
    const [request] = intake.requests;
    expect(request?.headers['user-agent']).toBe(USER_AGENT);
    expect(request?.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(request?.body ?? '')).toEqual(PAYLOAD);
  });

  it('does not follow a redirect and does not retry it', async () => {
    intake.respond((res) => {
      res.writeHead(307, { location: `${intake.url}/elsewhere` }).end();
    });
    const result = await createPharnSender({ key: KEY, url: intake.url }).send(PAYLOAD);
    expect(result).toMatchObject({ ok: false, status: 307, retry: false, unauthorized: false });
    expect(intake.requests).toHaveLength(1);
  });

  it('reports a 401 as unauthorized, a 5xx and a network failure as worth a retry, never quoting the key', async () => {
    intake.respond((res) => res.writeHead(401).end());
    const sender = createPharnSender({ key: KEY, url: intake.url });
    const unauthorized = await sender.send(PAYLOAD);
    expect(unauthorized).toMatchObject({
      ok: false,
      status: 401,
      retry: false,
      unauthorized: true,
    });
    intake.respond((res) => res.writeHead(503).end());
    expect(await sender.send(PAYLOAD)).toMatchObject({ ok: false, status: 503, retry: true });
    await intake.close();
    const down = await sender.send(PAYLOAD);
    expect(down).toMatchObject({ ok: false, retry: true, unauthorized: false });
    for (const result of [unauthorized, down]) {
      expect(JSON.stringify(result)).not.toContain(KEY);
      expect(JSON.stringify(result)).not.toContain('/api/v1/errors');
    }
    intake = await startIntake();
  });

  it.each([
    ['seconds', '7', 7000],
    ['a passed HTTP date', 'Thu, 01 Jan 2026 00:00:00 GMT', 0],
    ['nothing', undefined, undefined],
    ['garbage', 'soon', undefined],
  ])('gives a 429’s retry-after in ms: %s', async (_name, value, retryAfterMs) => {
    intake.respond((res) => {
      res.writeHead(429, value === undefined ? {} : { 'retry-after': value }).end();
    });
    const result = await createPharnSender({ key: KEY, url: intake.url }).send(PAYLOAD);
    expect(result).toEqual({
      ok: false,
      status: 429,
      retry: true,
      unauthorized: false,
      reason: expect.stringContaining('status 429') as string,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  });

  it('gives no retryAfterMs for a 503, whatever its retry-after', async () => {
    intake.respond((res) => res.writeHead(503, { 'retry-after': '7' }).end());
    const result = await createPharnSender({ key: KEY, url: intake.url }).send(PAYLOAD);
    expect(result).toMatchObject({ ok: false, status: 503 });
    expect(result).not.toHaveProperty('retryAfterMs');
  });

  it.each([
    { status: 307, retry: false, unauthorized: false },
    { status: 400, retry: false, unauthorized: false },
    { status: 401, retry: false, unauthorized: true },
    { status: 403, retry: false, unauthorized: true },
    { status: 503, retry: true, unauthorized: false },
  ])(
    'a $status whose body breaks off is still a $status: retry $retry, unauthorized $unauthorized',
    async (expected) => {
      intake.respond((res) => {
        res.writeHead(expected.status, { 'content-length': '100' });
        res.write('partial', () => res.destroy());
      });
      const result = await createPharnSender({ key: KEY, url: intake.url }).send(PAYLOAD);
      expect(result).toMatchObject({ ok: false, ...expected });
    },
  );
});
