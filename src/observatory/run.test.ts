import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, makeSample, tempDir } from '../../test/support.js';
import type { ErrorRecord } from '../agent/error-record.js';
import { schemaErrors, startIntake, type Intake } from '../pharn/fixtures/intake.js';
import type { PharnPayload } from '../pharn/index.js';
import { NOT_SENT, PENDING, SENT, type ToWorker } from './protocol.js';
import { runObservatory } from './run.js';
import type { ObservatorySettings } from './settings.js';

// The worker thread's side, run here on the test's thread over a MessageChannel.

const COMMIT = 'c0ffee0123456789abcdef0123456789abcdef01';
const KEY = ['test', 'key', 'run'].join('-');

let stderr: string[] = [];
const intakes: Intake[] = [];

beforeEach(() => {
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    stderr.push(String(text));
    return true;
  });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(intakes.splice(0).map((intake) => intake.close()));
});
afterAll(cleanup, 60_000);

/** A built file whose line 2 maps to src/app.ts line 8. */
function writeBuild(): { root: string; file: string } {
  const root = realpathSync(tempDir('pharn-node-diagnostics-observatory-run-'));
  mkdirSync(join(root, 'dist'));
  const file = join(root, 'dist', 'app.js');
  writeFileSync(file, '// built\nfail();\n//# sourceMappingURL=app.js.map\n');
  writeFileSync(
    `${file}.map`,
    JSON.stringify({ version: 3, sources: ['../src/app.ts'], names: [], mappings: 'AAAA;AAOA' }),
  );
  return { root, file };
}

type Running = {
  port: MessagePort;
  post: (message: ToWorker) => void;
  taken: () => number;
  outcome: () => number;
  ended: Promise<void>;
  exit: ReturnType<typeof vi.fn>;
};

async function run(settings: Partial<ObservatorySettings>): Promise<Running & { intake: Intake }> {
  const intake = await startIntake();
  intakes.push(intake);
  const { port1, port2 } = new MessageChannel();
  let taken = 0;
  port1.on('message', () => {
    taken += 1;
  });
  const done = new Int32Array(new SharedArrayBuffer(4));
  const exit = vi.fn(() => {
    port2.close();
  });
  const ended = runObservatory(
    port2,
    {
      settings: { key: KEY, url: intake.url, schemaVersion: 1, repoRoot: '/', ...settings },
      done,
    },
    exit,
  );
  return {
    intake,
    port: port2,
    post: (message) => port1.postMessage(message),
    taken: () => taken,
    outcome: () => Atomics.load(done, 0),
    ended,
    exit,
  };
}

function errorLine(file: string): string {
  const record: ErrorRecord = {
    type: 'error',
    pid: process.pid,
    timestamp: Date.now(),
    class: 'TypeError',
    origin: 'uncaught',
    frames: [{ function: 'fail', file, line: 2, column: 1 }],
  };
  return `${JSON.stringify(record)}\n`;
}

function sampleLine(requests: number): string {
  const sample = { ...makeSample(Date.now()), pid: process.pid, requests };
  return `${JSON.stringify(sample)}\n`;
}

describe('runObservatory', () => {
  it('sends mapped frames under the repo folder, the commit and the request count', async () => {
    const { root, file } = writeBuild();
    const running = await run({ repoRoot: root, repoSubdir: 'apps/api', commit: COMMIT });
    // The error comes first, as at a crash before the agent's config is loaded: no header line yet.
    running.post({ lines: errorLine(file) });
    await vi.waitFor(() => expect(running.taken()).toBe(1), 10_000);
    running.post({ lines: sampleLine(2) + sampleLine(5) });
    await vi.waitFor(() => expect(running.taken()).toBe(2), 10_000);
    expect(running.outcome()).toBe(PENDING);
    running.post({ end: true });
    await running.ended;

    expect(running.outcome()).toBe(SENT);
    expect(running.exit.mock.calls).toEqual([[0]]);
    expect(running.intake.requests).toHaveLength(1);
    const body = JSON.parse(running.intake.requests[0]?.body ?? '') as PharnPayload;
    expect(schemaErrors(body)).toEqual([]);
    expect(body.groups).toMatchObject([
      {
        class: 'TypeError',
        commit: COMMIT,
        count: 1,
        frames: [{ inApp: true, path: 'apps/api/src/app.ts', line: 8 }],
      },
    ]);
    expect(body.groups[0]?.frames[0]).not.toHaveProperty('unmapped');
    expect(body.traffic).toEqual([{ commit: COMMIT, requests: 5, dropped: 0 }]);
    expect(stderr).toEqual([
      `[pharn-node-diagnostics] sending error groups and request counts to ${new URL(running.intake.url).origin} ` +
        '(PHARN_NODE_DIAGNOSTICS_PHARN_KEY is set): class, code, origin, frames, commit and counts, never messages\n',
    ]);
  });

  it('with nothing to send makes no request and still ends as sent', async () => {
    const running = await run({});
    running.post({ end: true });
    await running.ended;
    expect(running.outcome()).toBe(SENT);
    expect(running.intake.requests).toEqual([]);
  });

  it.each([
    ['errors', errorLine('/app/server.js')],
    ['request counts', sampleLine(3)],
  ])(
    'stores NOT_SENT when the last %s are refused, and leaves the report to the main thread',
    async (_what, line) => {
      const running = await run({});
      running.intake.respond((res) => {
        res.writeHead(400).end();
      });
      running.post({ lines: line });
      running.post({ end: true });
      await running.ended;
      expect(running.intake.requests).toHaveLength(1);
      expect(running.outcome()).toBe(NOT_SENT);
      expect(running.exit.mock.calls).toEqual([[0]]);
      expect(stderr).toHaveLength(1);
    },
  );

  it('reports a send that fails while the app runs, naming the origin only', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const running = await run({});
    running.intake.respond((res) => {
      res.writeHead(401).end();
    });
    running.post({ lines: errorLine('/app/server.js') });
    await vi.waitFor(() => expect(running.taken()).toBe(1), 10_000);
    await vi.waitFor(() => {
      vi.advanceTimersByTime(10_000);
      expect(stderr).toHaveLength(2);
    }, 10_000);
    const { origin } = new URL(running.intake.url);
    expect(stderr[1]).toMatch(
      `[pharn-node-diagnostics] pharn.dev link: sending to ${origin} failed: `,
    );
    expect(stderr[1]).not.toContain('/api/v1/errors');
    expect(stderr[1]).not.toContain(KEY);
    running.post({ end: true });
    await running.ended;
    // The failure was reported when it happened; nothing was left at the end.
    expect(running.outcome()).toBe(SENT);
  });

  it('reports a failure to run and exits with code 1', async () => {
    const running = await run({ key: '' });
    await running.ended;
    expect(running.outcome()).toBe(NOT_SENT);
    expect(running.exit.mock.calls).toEqual([[1]]);
    expect(stderr).toEqual([
      '[pharn-node-diagnostics] the observatory stopped: pharn: key must be 1 to 512 visible ASCII characters\n',
    ]);
  });

  it('stops with code 1 when a message cannot be read, also while it waits for lines', async () => {
    const running = await run({});
    running.port.emit('messageerror', new Error('bad clone'));
    await running.ended;
    expect(running.outcome()).toBe(NOT_SENT);
    expect(running.exit.mock.calls).toEqual([[1]]);
    // The first line says what is sent, and where.
    expect(stderr.slice(1)).toEqual([
      '[pharn-node-diagnostics] the observatory stopped: a message could not be read: bad clone\n',
    ]);
  });
});
