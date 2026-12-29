import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startIntake, type Intake } from '../../test/intake.js';
import {
  cleanup,
  cliEnv,
  INPUT_ENDED_LINE,
  makeSample,
  RUN_TIMEOUT_MS,
  sleep,
  startCli,
  stopCli,
  waitForStderr,
} from '../../test/support.js';
import { encodeNdjsonLine } from '../agent/ndjson-exporter.js';
import { removedVariablesWarning } from './removed-variables.js';

// CORE-1928: a deployment that still sets the variables of the link removed in 0.10.0. The built CLI
// starts, sends nothing anywhere and says once that they are not used. The receiver is on 127.0.0.1.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'removed'].join('-');
const PREFIX = 'PHARN_NODE_DIAGNOSTICS_';

afterAll(cleanup, 60_000);

let receiver: Intake;
beforeEach(async () => {
  receiver = await startIntake();
});
afterEach(() => receiver.close());

/** Every variable of the link, on, with each address at the receiver. */
function oldEnvironment(): Record<string, string> {
  const { origin } = new URL(receiver.url);
  return {
    [`${PREFIX}PHARN_KEY`]: KEY,
    [`${PREFIX}PHARN_PREVIEW_KEY`]: KEY,
    [`${PREFIX}PHARN_URL`]: receiver.url,
    [`${PREFIX}PHARN_SCHEMA_VERSION`]: '2',
    [`${PREFIX}PHARN_MESSAGES`]: '1',
    [`${PREFIX}PHARN_CONTENT_URL`]: `${origin}/content`,
    [`${PREFIX}OBSERVATORY`]: '1',
    [`${PREFIX}OBSERVATORY_URL`]: `${origin}/otlp`,
  };
}

/** Pipes a sample, a span and an error into the built CLI, stops it, and returns its stderr. */
async function serve(env: Record<string, string>): Promise<string> {
  const timestamp = Date.now() - 1000;
  const cli = startCli(['serve', '--port', '0', '--no-passthrough'], cliEnv(env));
  const records = [
    { ...makeSample(timestamp), pid: 7 },
    {
      type: 'span',
      pid: 7,
      traceId: 'a'.repeat(32),
      spanId: '1'.repeat(16),
      name: 'GET /users/42',
      method: 'GET',
      path: '/users/42',
      startTimeMs: timestamp,
      durationNs: 5_000_000,
      statusCode: 500,
    },
    {
      type: 'error',
      pid: 7,
      timestamp,
      origin: 'uncaught',
      class: 'RangeError',
      message: 'cannot boot',
      frames: [{ file: '/srv/app/dist/app.js', line: 2, column: 1, function: 'boot' }],
    },
  ];
  cli.child.stdin.end(records.map((record) => encodeNdjsonLine(record)).join(''));
  await waitForStderr(cli, INPUT_ENDED_LINE, RUN_TIMEOUT_MS);
  // Longer than the second an exporter waits for a full batch.
  await sleep(1500);
  await stopCli(cli);
  // On Windows a SIGTERM ends the process without running its handlers.
  if (process.platform !== 'win32') expect(cli.exitInfo()?.code).toBe(0);
  return cli.stderr();
}

const warningsIn = (stderr: string): string[] =>
  stderr.split('\n').filter((line) => line.includes('warning:'));

describe('pharn-node-diagnostics serve with the variables of the removed link', () => {
  it('starts, sends nothing and prints one warning that names them, not their values', async () => {
    const env = oldEnvironment();
    const stderr = await serve(env);
    expect(receiver.requests).toEqual([]);
    expect(warningsIn(stderr)).toEqual([
      `pharn-node-diagnostics: warning: ${Object.keys(env).join(', ')} are not used: the hosted link was removed in 0.10.0`,
    ]);
    expect(stderr.indexOf('dashboard at ')).toBeLessThan(stderr.indexOf('warning:'));
    expect(stderr).not.toContain(KEY);
    expect(stderr).not.toContain(new URL(receiver.url).origin);
    expect(stderr).not.toMatch(/sending|pharn\.dropped|otlp\./);
  }, 60_000);

  it('uses OTEL_EXPORTER_OTLP_ENDPOINT, which the old opt-in left unused', async () => {
    const endpoint = `${new URL(receiver.url).origin}/collector`;
    const stderr = await serve({ ...oldEnvironment(), OTEL_EXPORTER_OTLP_ENDPOINT: endpoint });
    expect(receiver.requests.map(({ url }) => url).sort()).toEqual([
      '/collector/v1/metrics',
      '/collector/v1/traces',
    ]);
    expect(JSON.stringify(receiver.requests)).not.toContain(KEY);
    expect(stderr).toContain('(OTEL_EXPORTER_OTLP_ENDPOINT), with request paths');
    expect(warningsIn(stderr)).toHaveLength(1);
  }, 60_000);
});

describe('removedVariablesWarning', () => {
  it('names one set variable, and nothing for none, empty ones or the names before 0.9.0', () => {
    expect(removedVariablesWarning({ [`${PREFIX}OBSERVATORY`]: '0' })).toBe(
      `warning: ${PREFIX}OBSERVATORY is not used: the hosted link was removed in 0.10.0`,
    );
    expect(removedVariablesWarning({})).toBeUndefined();
    expect(removedVariablesWarning({ [`${PREFIX}PHARN_KEY`]: '' })).toBeUndefined();
    expect(removedVariablesWarning({ PHARGUS_PHARN_KEY: KEY })).toBeUndefined();
  });
});
