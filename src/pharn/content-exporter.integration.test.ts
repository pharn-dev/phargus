import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ErrorRecord } from '../agent/error-record.js';
import { createCollector } from '../collector/index.js';
import { USER_AGENT } from '../shared/sdk.js';
import { startIntake, type Intake } from './fixtures/intake.js';
import { MESSAGE_MARKERS } from './fixtures/message-markers.js';
import {
  createPharnContentExporter,
  createPharnExporter,
  DEFAULT_PHARN_URL,
  type PharnContentExporter,
  type PharnPayload,
} from './index.js';

// CORE-1136: redacted error messages leave as OTLP log records, apart from the pharn.dev payload:
// one per group and window, with a closed list of fields, and a failure never reaches the caller.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'content'].join('-');
const COMMITS = ['a'.repeat(40), 'b'.repeat(40)] as const;
/** An hour ago: the collector refuses an error more than 24 hours ahead of its clock. */
const T0 = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;

function errorOf(fn: string, message?: string, more: Partial<ErrorRecord> = {}): ErrorRecord {
  return {
    type: 'error',
    pid: 7,
    timestamp: T0,
    origin: 'uncaught',
    class: 'TypeError',
    code: 'E_MARKER_CODE',
    traceId: 'c'.repeat(32),
    route: '/marker-route/:id',
    frames: [{ file: '/srv/app/dist/marker-file.js', line: 10, column: 3, function: fn }],
    ...(message === undefined ? {} : { message }),
    ...more,
  };
}

type Attribute = { key: string; value: { stringValue: string } };
type Body = {
  resourceLogs: {
    resource: { attributes: Attribute[] };
    scopeLogs: { scope: { name: string }; logRecords: { attributes: Attribute[] }[] }[];
  }[];
};
type Sent = { commit: string | undefined; attributes: Record<string, string> };

function sentBy(target: Intake): Sent[] {
  return target.requests
    .flatMap(({ body }) => (JSON.parse(body) as Body).resourceLogs)
    .flatMap(({ resource, scopeLogs }) =>
      scopeLogs
        .flatMap(({ logRecords }) => logRecords)
        .map(({ attributes }) => ({
          commit: resource.attributes[0]?.value.stringValue,
          attributes: Object.fromEntries(attributes.map((a) => [a.key, a.value.stringValue])),
        })),
    );
}
const messagesAt = (target: Intake): (string | undefined)[] =>
  sentBy(target).map(({ attributes }) => attributes['exception.message']);

let intake: Intake;
const exporters: { close(): Promise<void> }[] = [];
const errors: Error[] = [];
function exporter(
  options: Partial<Parameters<typeof createPharnContentExporter>[0]> = {},
): PharnContentExporter {
  const created = createPharnContentExporter({
    key: KEY,
    url: `${intake.url}/marker-path`,
    onError: (error) => errors.push(error),
    ...options,
  });
  exporters.push(created);
  return created;
}

beforeEach(async () => {
  intake = await startIntake();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(exporters.splice(0).map((created) => created.close()));
  await intake.close();
  errors.length = 0;
  // The mark a key leaves on the process (`src/shared/pharn-key.ts`).
  Reflect.deleteProperty(globalThis, Symbol.for('pharn-node-diagnostics.pharnKey'));
});

/** Returns a function that moves `performance.now()` forward. */
function movableClock(): (ms: number) => void {
  let ahead = 0;
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() + ahead);
  return (ms) => {
    ahead += ms;
  };
}

describe('createPharnContentExporter: what is sent', () => {
  it('nothing planted in the messages is in any body, through a real collector', async () => {
    const link = exporter();
    const collector = createCollector({ windowMs: 1000, capacity: 10 });
    collector.subscribe(link.listener);
    await collector.consume(
      Readable.from(MESSAGE_MARKERS.map(({ message }, n) => errorOf(`fn${String(n)}`, message))),
    );
    await collector.close();
    await link.close();
    expect(link.sent).toBe(MESSAGE_MARKERS.length);
    expect(link.dropped).toBe(0);
    const sent = messagesAt(intake);
    expect(sent).toHaveLength(MESSAGE_MARKERS.length);
    for (const [n, { kind, planted }] of MESSAGE_MARKERS.entries()) {
      for (const marker of planted) expect(sent[n], kind).not.toContain(marker);
    }
    // The longer ones, anywhere in what was sent; a short one can be in an id or a timestamp.
    const bodies = intake.requests.map(({ body }) => body).join('\n');
    for (const marker of MESSAGE_MARKERS.flatMap(({ planted }) => planted)) {
      if (marker.length > 5) expect(bodies).not.toContain(marker);
    }
  });

  it('is exactly this body, with the signature the pharn.dev payload has', async () => {
    const link = exporter();
    const payloads = await startIntake();
    const groups = createPharnExporter({ key: KEY, url: payloads.url });
    exporters.push(groups, payloads);
    const error = errorOf('load', 'no user alice@example.com', { commit: COMMITS[0] });
    link.listener.error?.(error);
    groups.listener.error?.(error);
    await Promise.all([link.flush(), groups.flush()]);

    const [group] = (JSON.parse(payloads.requests[0]?.body ?? '') as PharnPayload).groups;
    expect(intake.requests).toHaveLength(1);
    const [request] = intake.requests;
    expect(JSON.parse(request?.body ?? '')).toEqual({
      resourceLogs: [
        {
          resource: {
            attributes: [{ key: 'vcs.ref.head.revision', value: { stringValue: COMMITS[0] } }],
          },
          scopeLogs: [
            {
              scope: { name: 'pharn-node-diagnostics' },
              logRecords: [
                {
                  timeUnixNano: `${String(T0)}000000`,
                  severityNumber: 17,
                  severityText: 'ERROR',
                  attributes: [
                    { key: 'exception.type', value: { stringValue: 'TypeError' } },
                    {
                      key: 'exception.message',
                      value: {
                        stringValue: expect.stringMatching(
                          /^no user \[id:[0-9a-f]{12}\]$/,
                        ) as string,
                      },
                    },
                    {
                      key: 'pharn_node_diagnostics.error.signature',
                      value: { stringValue: group?.signature },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    // The frames, code, route, trace id and pid stay here.
    expect(request?.body).not.toMatch(/marker/i);
    expect(request?.body).not.toContain('c'.repeat(32));
    expect(request?.url).toBe('/api/v1/errors/marker-path');
    expect(request?.headers).toMatchObject({
      authorization: `Bearer ${KEY}`,
      'user-agent': USER_AGENT,
      'content-type': 'application/json',
    });
    expect(request?.headers['content-encoding']).toBeUndefined();
  });

  it('keeps the commit of each error in one request, and sends no attribute without one', async () => {
    const link = exporter();
    for (const commit of COMMITS) link.listener.error?.(errorOf('load', 'failed', { commit }));
    link.listener.error?.(errorOf('load', 'failed'));
    link.listener.error?.(errorOf('save', 'failed', { commit: 'not a commit' }));
    await link.flush();
    expect(intake.requests).toHaveLength(1);
    expect(sentBy(intake).map(({ commit }) => commit)).toEqual([...COMMITS, undefined, undefined]);
  });

  it('sends one message per group and window, the first one', async () => {
    const advance = movableClock();
    const link = exporter();
    for (const message of ['first', 'second', 'third']) {
      link.listener.error?.(errorOf('load', message));
    }
    link.listener.error?.(errorOf('save', 'other group'));
    await link.flush();
    expect(messagesAt(intake)).toEqual(['first', 'other group']);
    advance(10_000);
    link.listener.error?.(errorOf('load', 'next window'));
    await link.flush();
    expect(messagesAt(intake)).toEqual(['first', 'other group', 'next window']);
    // A repeat is not a loss.
    expect([link.sent, link.dropped]).toEqual([3, 0]);
  });

  it('sends the messages of 100 groups in one window and counts the rest as dropped', async () => {
    const link = exporter();
    for (let n = 0; n < 101; n += 1) link.listener.error?.(errorOf(`fn${String(n)}`, 'failed'));
    await link.flush();
    expect([link.sent, link.dropped]).toEqual([100, 1]);
    expect(sentBy(intake)).toHaveLength(100);
  });

  it('makes no request for an error without a message', async () => {
    const link = exporter();
    link.listener.error?.(errorOf('load'));
    link.listener.error?.(errorOf('load', ''));
    await link.close();
    expect(intake.requests).toHaveLength(0);
    expect([link.sent, link.dropped]).toEqual([0, 0]);
  });

  it('drops the message of an error the pharn.dev payload cannot carry', async () => {
    const link = exporter();
    const secretClass = ['gh', 'p_', 'aB3d'.repeat(9)].join('');
    link.listener.error?.(errorOf('load', 'failed', { class: secretClass }));
    link.listener.error?.(errorOf('load', 'failed', { class: 'no class' }));
    await link.close();
    expect(intake.requests).toHaveLength(0);
    expect([link.sent, link.dropped]).toEqual([0, 2]);
  });
});

describe('createPharnContentExporter: failures', () => {
  it.each([500, 401])('counts a message answered with %i as dropped', async (status) => {
    intake.respond((res) => res.writeHead(status).end());
    const link = exporter();
    link.listener.error?.(errorOf('load', 'failed'));
    await link.flush();
    expect(intake.requests).toHaveLength(1);
    expect([link.sent, link.dropped]).toEqual([0, 1]);
    expect(errors.map(({ message }) => message)).toEqual([
      `pharn.dev messages: OTLP export to ${link.origin} failed: status ${String(status)}`,
    ]);
    expect(link.origin).toBe(new URL(intake.url).origin);
  });

  it('reports a failure once, and again only after a success', async () => {
    intake.respond((res) => res.writeHead(500).end());
    const link = exporter();
    const send = async (fn: string): Promise<void> => {
      link.listener.error?.(errorOf(fn, 'failed'));
      await link.flush();
    };
    await send('a');
    await send('b');
    expect(errors).toHaveLength(1);
    intake.respond((res) => res.writeHead(200).end());
    await send('c');
    intake.respond((res) => res.writeHead(500).end());
    await send('d');
    await send('e');
    expect(errors).toHaveLength(2);
    expect([link.sent, link.dropped]).toEqual([1, 4]);
  });

  it('close() gives up on an endpoint that never answers after about 2 s', async () => {
    intake.respond(() => undefined);
    const link = exporter();
    link.listener.error?.(errorOf('load', 'failed'));
    const started = performance.now();
    await link.close();
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThan(1900);
    expect(elapsed).toBeLessThan(6000);
    expect([link.sent, link.dropped]).toEqual([0, 1]);
    expect(errors).toHaveLength(1);
    // After close: dropped, still without a throw.
    link.listener.error?.(errorOf('save', 'failed'));
    expect(link.dropped).toBe(2);
  }, 15_000);

  it('names neither the key nor the path when the connection is refused', async () => {
    const link = exporter();
    await intake.close();
    link.listener.error?.(errorOf('load', 'the message'));
    await link.close();
    expect([link.sent, link.dropped]).toEqual([0, 1]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain(`${link.origin} failed: fetch failed (ECONNREFUSED)`);
    expect(errors[0]?.message).not.toContain(KEY);
    expect(errors[0]?.message).not.toContain('marker-path');
    expect(errors[0]?.message).not.toContain('the message');
  }, 15_000);

  it('turns an onError that throws, or none, into a process warning', async () => {
    intake.respond((res) => res.writeHead(500).end());
    const warnings: string[] = [];
    vi.spyOn(process, 'emitWarning').mockImplementation((warning) => {
      warnings.push(String(warning));
    });
    const throwing = exporter({
      onError: () => {
        throw new Error('from the callback');
      },
    });
    const silent = createPharnContentExporter({ key: KEY, url: intake.url });
    exporters.push(silent);
    for (const link of [throwing, silent]) {
      link.listener.error?.(errorOf('load', 'failed'));
      await link.flush();
    }
    const expected = `Error: pharn.dev messages: OTLP export to ${silent.origin} failed: status 500`;
    expect(warnings).toEqual([expected, expected]);
  });

  it('counts the log records the endpoint rejected in a 2xx answer', async () => {
    intake.respond((res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ partialSuccess: { rejectedLogRecords: '2', errorMessage: 'no' } }));
    });
    const link = exporter();
    for (const fn of ['a', 'b', 'c']) link.listener.error?.(errorOf(fn, 'failed'));
    await link.flush();
    expect([link.sent, link.dropped]).toEqual([0, 2]);
    expect(errors[0]?.message).toMatch(/rejected 2 span\(s\), data point\(s\) or log record\(s\)$/);
  });

  it('follows no redirect: the other origin gets no request', async () => {
    const other = await startIntake();
    exporters.push(other);
    intake.respond((res) => res.writeHead(307, { location: other.url }).end());
    const link = exporter();
    link.listener.error?.(errorOf('load', 'failed'));
    await link.flush();
    expect([intake.requests.length, other.requests.length]).toEqual([1, 0]);
    expect([link.sent, link.dropped]).toEqual([0, 1]);
    expect(errors.map(({ message }) => message)).toEqual([
      `pharn.dev messages: OTLP export to ${link.origin} failed: redirect (status 307) not followed`,
    ]);
  });

  it('counts every message of a long burst and holds at most 1000', async () => {
    intake.respond(() => undefined);
    const advance = movableClock();
    const link = exporter();
    const windows = 15;
    for (let w = 0; w < windows; w += 1) {
      for (let n = 0; n < 100; n += 1) {
        link.listener.error?.(errorOf(`fn${String(w)}_${String(n)}`, 'failed'));
      }
      // 100 are in the request that gets no answer, at most 1000 wait, the oldest of the rest are gone.
      expect(link.dropped).toBe(Math.max(0, w * 100 - 1000));
      advance(10_000);
    }
    await link.close();
    expect(intake.requests).toHaveLength(1);
    expect([link.sent, link.dropped]).toEqual([0, windows * 100]);
  }, 15_000);
});

describe('createPharnContentExporter: options', () => {
  it('throws without a key or an address, or with a bad one, and never calls fetch', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const create = (key: unknown, url: unknown) => () =>
      createPharnContentExporter({ key: key as string, url: url as string });
    expect(create(undefined, intake.url)).toThrow(/key/);
    expect(create('', intake.url)).toThrow(/key/);
    // No default: the intake for error groups must not get messages.
    expect(create(KEY, undefined)).toThrow(/url/);
    for (const url of ['http://content.example/v1/logs', 'https://user:pw@content.example/']) {
      expect(create(KEY, url)).toThrow(/^pharn: url must (?!.*content\.example)/);
    }
    for (const url of [DEFAULT_PHARN_URL, `${DEFAULT_PHARN_URL}/`, `${DEFAULT_PHARN_URL}?x=1`]) {
      expect(create(KEY, url)).toThrow(/^pharn: url must not be DEFAULT_PHARN_URL/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
