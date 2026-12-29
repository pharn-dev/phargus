import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, makeSample, tempDir, waitFor } from '../../test/support.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import { schemaErrors, startIntake, type Intake } from '../pharn/fixtures/intake.js';
import type { PharnPayload } from '../pharn/index.js';
import { main, type MainIo } from './main.js';

// CORE-1136: `pharn-node-diagnostics serve` sends redacted error messages only with PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES on, a key
// and an address, and the error groups it sends to pharn.dev are the same bytes with and without it.

/** Test values, not credentials: built so no secret scanner reads them as one. */
const KEY = ['test', 'key', 'messages'].join('-');
const COMMIT = 'c0ffee0123456789abcdef0123456789abcdef01';
const INPUT_ENDED = 'input ended; still serving the collected data (Ctrl-C to stop)';
const TIMEOUT_MS = 20_000;

const intakes: Intake[] = [];
async function intake(): Promise<Intake> {
  const started = await startIntake();
  intakes.push(started);
  return started;
}
afterAll(cleanup, 60_000);
afterEach(async () => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, Symbol.for('pharn-node-diagnostics.pharnKey'));
  await Promise.all(intakes.splice(0).map((started) => started.close()));
});

/**
 * What an app run with PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1 writes: 3 errors in 2 groups, with their messages.
 * `extra` lines go right after the header.
 */
function writeCapture(extra: object[] = []): string {
  const path = join(tempDir('pharn-node-diagnostics-serve-messages-'), 'capture.ndjson');
  const now = Date.now();
  const error = (n: number, fn: string, message: string): object => ({
    type: 'error',
    pid: 7,
    timestamp: now - 1000 + n,
    origin: 'uncaught',
    class: 'RangeError',
    message,
    frames: [{ file: '/srv/app/dist/app.js', line: 2, column: 1, function: fn }],
  });
  const lines = [
    { type: 'header', pid: 7, nodeVersion: '22.18.0', commit: COMMIT },
    ...extra,
    error(0, 'load', 'marker words for alice@example.com'),
    error(1, 'load', 'marker words for bob@example.com'),
    error(2, 'save', 'marker failure, password: hunter'),
  ];
  writeFileSync(path, lines.map((line) => encodeNdjsonLine(line)).join(''));
  return path;
}

type Served = { lines: string[]; code: number };

/** Runs serve on the capture and stops it once the input is read, unless it exits by itself. */
async function serve(env: NodeJS.ProcessEnv, capture = writeCapture()): Promise<Served> {
  const signals = new EventEmitter();
  const lines: string[] = [];
  const io: MainIo = {
    env,
    stdin: () => new PassThrough(),
    output: () => new PassThrough(),
    signals,
    write: (text) => lines.push(text),
    forceExit: (code) => {
      throw new Error(`forced exit ${String(code)}: ${lines.join('\n')}`);
    },
    stdout: () => undefined,
  };
  let exit: number | undefined;
  const exited = main(['serve', '--port', '0', capture], io).then((code) => (exit = code));
  await waitFor(
    () => exit !== undefined || lines.includes(INPUT_ENDED),
    TIMEOUT_MS,
    () => lines.join('\n'),
  );
  signals.emit('SIGTERM');
  return { code: await exited, lines };
}

const bodyOf = (target: Intake): string => {
  expect(target.requests).toHaveLength(1);
  return target.requests[0]?.body ?? '';
};
const originOf = (target: Intake): string => new URL(target.url).origin;

/** Everything of the messages in the capture, whole or in part. */
const MESSAGE_TEXT = /marker|alice|bob|example\.com|hunter/;

describe('pharn-node-diagnostics serve and redacted error messages', () => {
  it.each([undefined, '', '0', 'false'])(
    'AC-1: with the switch %j, no message leaves, though the input has them and the address is set',
    async (value) => {
      const [errors, content] = [await intake(), await intake()];
      const { code, lines } = await serve({
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
        PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: content.url,
        PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES: '1',
        ...(value === undefined ? {} : { PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: value }),
      });
      expect(code).toBe(0);
      expect(content.requests).toHaveLength(0);
      expect(bodyOf(errors)).not.toMatch(MESSAGE_TEXT);
      expect(lines.join('\n')).not.toMatch(/redacted|messagesSent|messagesDropped/);
    },
    30_000,
  );

  it.each([
    [
      'no key',
      { PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: 'http://127.0.0.1:9/v1/logs' },
      /PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES needs a pharn\.dev key: set PHARN_NODE_DIAGNOSTICS_PHARN_KEY$/m,
    ],
    [
      'no address',
      { PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY },
      /PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES needs an address: set PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL/,
    ],
    [
      'the address of the error groups',
      {
        PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
        PHARN_NODE_DIAGNOSTICS_PHARN_URL: 'http://127.0.0.1:9/intake',
        PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: 'http://127.0.0.1:9/intake',
      },
      /PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL must not be the address error groups go to/,
    ],
  ])('AC-1: with the switch on and %s, exits with 2 and sends nothing', async (_what, env, why) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { code, lines } = await serve({ ...env, PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: '1' });
    expect(code).toBe(2);
    expect(lines.join('\n')).toMatch(why);
    expect(lines.join('\n')).not.toContain(KEY);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('with the switch on, sends the first message of each group, redacted, and says so', async () => {
    const [errors, content] = [await intake(), await intake()];
    const { code, lines } = await serve({
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
      PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: '1',
      PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: content.url,
    });
    expect(code).toBe(0);
    const body = bodyOf(content);
    expect(body).not.toMatch(/alice|bob|example\.com|hunter/);
    const sent = [...body.matchAll(/"exception\.message","value":\{"stringValue":"([^"]*)"/g)];
    expect(sent.map(([, message]) => message)).toEqual([
      expect.stringMatching(/^marker words for \[id:[0-9a-f]{12}\]$/),
      'marker failure, password: [secret]',
    ]);
    expect(body).toContain(COMMIT);
    // Linked to the groups the other request carries.
    const { groups } = JSON.parse(bodyOf(errors)) as PharnPayload;
    expect(groups).toHaveLength(2);
    for (const { signature } of groups) expect(body).toContain(signature);
    expect(content.requests[0]?.headers['authorization']).toBe(`Bearer ${KEY}`);

    expect(lines).toContain(
      `sending error groups to ${originOf(errors)} (PHARN_NODE_DIAGNOSTICS_PHARN_KEY is set): class, code, origin, frames, commit and counts, never messages`,
    );
    expect(lines).toContain(
      `sending redacted error messages to ${originOf(content)} (PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES is on): the first of each error group in each 10 s window, from an app run with PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1`,
    );
    expect(lines.at(-1)).toMatch(
      / pharn\.dropped=0 pharn\.messagesSent=2 pharn\.messagesDropped=0$/,
    );
    expect(lines.join('\n')).not.toContain(KEY);
  }, 30_000);

  it('with the content endpoint down, says so once, counts the loss and still sends the groups', async () => {
    const [errors, content] = [await intake(), await intake()];
    await content.close();
    const { code, lines } = await serve({
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
      PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: 'true',
      PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: content.url,
    });
    expect(code).toBe(0);
    expect(lines.filter((line) => line.startsWith('pharn.dev messages:'))).toHaveLength(1);
    expect(lines.at(-1)).toMatch(
      / pharn\.dropped=0 pharn\.messagesSent=0 pharn\.messagesDropped=2$/,
    );
    expect(errors.requests).toHaveLength(1);
  }, 30_000);

  it.each([1, 2] as const)(
    'AC-3: the error groups are the same bytes with the switch off and on, schema version %i',
    async (version) => {
      const capture = writeCapture();
      const bodies: string[] = [];
      for (const value of ['0', '1']) {
        const [errors, content] = [await intake(), await intake()];
        await serve(
          {
            PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
            PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
            PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION: String(version),
            PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: value,
            PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: content.url,
          },
          capture,
        );
        expect(content.requests).toHaveLength(Number(value));
        bodies.push(bodyOf(errors));
      }
      const [off, on] = bodies.map((body) =>
        // Random in every version 2 body; version 1 has none.
        version === 1 ? body : body.replace(/"batchId":"[0-9a-f]{32}"/, '"batchId":""'),
      );
      expect(on).toBe(off);
      expect(schemaErrors(JSON.parse(bodies[1] ?? ''), version)).toEqual([]);
      expect(on).not.toMatch(MESSAGE_TEXT);
    },
    30_000,
  );

  it.each(['0', '1'])(
    'with an OTLP endpoint too and the switch %s, no OTLP body holds any message text',
    async (value) => {
      const [errors, content, otlp] = [await intake(), await intake(), await intake()];
      const at = Date.now() - 1000;
      const span = {
        type: 'span',
        pid: 7,
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        name: 'GET /',
        method: 'GET',
        path: '/',
        startTimeMs: at,
        durationNs: 5_000_000,
        statusCode: 500,
      };
      const { code } = await serve(
        {
          PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
          PHARN_NODE_DIAGNOSTICS_PHARN_URL: errors.url,
          PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES: value,
          PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL: content.url,
          OTEL_EXPORTER_OTLP_ENDPOINT: originOf(otlp),
        },
        writeCapture([{ ...makeSample(at), pid: 7 }, span]),
      );
      expect(code).toBe(0);
      // Without both requests the check below would prove nothing.
      expect(otlp.requests.map(({ url }) => url).sort()).toEqual(['/v1/metrics', '/v1/traces']);
      expect(otlp.requests.map(({ body }) => body).join('\n')).not.toMatch(MESSAGE_TEXT);
      expect(content.requests).toHaveLength(Number(value));
    },
    30_000,
  );
});
