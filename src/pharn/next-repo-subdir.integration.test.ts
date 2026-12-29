import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, sleep, tempDir, waitFor } from '../../test/support.js';
import { errorSignature } from '../collector/error-signature.js';
import { schemaErrors, startIntake, type Intake } from './fixtures/intake.js';
import { makeMonorepo, type Monorepo } from './fixtures/monorepo.js';
import type { NextErrorReporterOptions } from './next.js';
import type { PharnPayload, PharnPayloadGroup } from './payload.js';

// CORE-1148: `reportNextError` for an app in a folder of its repository. PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR names
// the folder, and every in-app path starts with it. The module is loaded anew for each test, because
// the warning about a bad value is given once per process.

/** A test value, not a credential: built so no secret scanner reads it as one. */
const KEY = ['test', 'key', 'subdir'].join('-');
const UNMAPPED = '.next/server/chunks/ssr/[root-of-the-server]__nomap._.js';
const MAPPER = '../analyzer/error-frames-in-process.js';

let intake: Intake;
let repo: Monorepo;
let failures: Error[];

beforeEach(async () => {
  vi.resetModules();
  intake = await startIntake();
  repo = makeMonorepo(tempDir('pharn-node-diagnostics-next-repo-subdir-'));
  failures = [];
});
afterEach(async () => {
  vi.doUnmock(MAPPER);
  vi.restoreAllMocks();
  await intake.close();
});
afterAll(cleanup, 60_000);

function options(
  env: Record<string, string>,
  extra: NextErrorReporterOptions = {},
): NextErrorReporterOptions {
  return {
    env: {
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: KEY,
      PHARN_NODE_DIAGNOSTICS_PHARN_URL: intake.url,
      ...env,
    },
    root: repo.app,
    onError: (error) => failures.push(error),
    ...extra,
  };
}

function appError(): Error {
  const error = new Error('boom');
  error.stack = [
    'Error: boom',
    `    at d (${repo.mappedChunk}:1:52)`,
    `    at d (${repo.unmappedChunk}:1:52)`,
    `    at dep (${repo.dependency}:1:1)`,
    '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)',
  ].join('\n');
  return error;
}

/** Waits for request number `count` and returns the group it sent. */
async function sentGroup(count = 1): Promise<PharnPayloadGroup | undefined> {
  await waitFor(() => intake.requests.length >= count, 10_000, `request ${String(count)}`);
  const body = JSON.parse(intake.requests[count - 1]?.body ?? '{}') as PharnPayload;
  expect(schemaErrors(body)).toEqual([]);
  return body.groups[0];
}

function pathsOf(group: PharnPayloadGroup | undefined): string[] {
  return (group?.frames ?? []).flatMap((frame) => (frame.inApp ? [frame.path] : []));
}

describe('reportNextError with PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR', () => {
  it('starts every in-app path with the folder, so each names a file of the repository', async () => {
    const { reportNextError } = await import('./next.js');
    reportNextError(
      appError(),
      {},
      {},
      options({ PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR: 'apps/web' }),
    );
    const group = await sentGroup();
    expect(group?.frames).toEqual([
      { inApp: true, path: 'apps/web/lib/thrower.ts', line: 10, column: 21, function: 'd' },
      {
        inApp: true,
        path: `apps/web/${UNMAPPED}`,
        line: 1,
        column: 52,
        function: 'd',
        unmapped: true,
      },
      { inApp: false, function: 'dep' },
      { inApp: false, function: 'process.processTicksAndRejections' },
    ]);
    for (const path of pathsOf(group)) {
      expect(existsSync(join(repo.root, path)), path).toBe(true);
    }
    // The receiver recomputes the signature from what it was sent.
    const frames = (group?.frames ?? []).map((frame) => ({
      file: '',
      line: 1,
      column: 1,
      ...frame,
    }));
    expect(group?.signature).toBe(errorSignature({ class: 'Error', frames }).signature);
    expect(failures).toEqual([]);
  });

  it('leaves the paths relative to the app without the setting', async () => {
    const { reportNextError } = await import('./next.js');
    reportNextError(appError(), {}, {}, options({}));
    expect(pathsOf(await sentGroup())).toEqual(['lib/thrower.ts', UNMAPPED]);
  });

  it.each(['../x', '/abs'])(
    'refuses %s with one process warning, also after a send that succeeded, and keeps the paths',
    async (value) => {
      const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
      const { reportNextError } = await import('./next.js');
      const env = { PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR: value };
      reportNextError(appError(), {}, {}, options(env));
      expect(pathsOf(await sentGroup(1))).toEqual(['lib/thrower.ts', UNMAPPED]);
      // Lets the reporter read the first answer.
      await sleep(100);
      reportNextError(appError(), {}, {}, options(env));
      expect(pathsOf(await sentGroup(2))).toEqual(['lib/thrower.ts', UNMAPPED]);
      await sleep(100);
      expect(emitWarning).toHaveBeenCalledTimes(1);
      expect(String(emitWarning.mock.calls[0]?.[0])).toContain(
        'PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR',
      );
      expect(String(emitWarning.mock.calls[0]?.[0])).toContain(JSON.stringify(value));
      expect(failures).toEqual([]);
    },
  );

  it('does not warn about a bad value without a key', async () => {
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const { reportNextError } = await import('./next.js');
    const env = {
      PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR: '../x',
      PHARN_NODE_DIAGNOSTICS_PHARN_KEY: '',
    };
    reportNextError(appError(), {}, {}, options(env));
    await sleep(100);
    expect(emitWarning).not.toHaveBeenCalled();
    expect(intake.requests).toHaveLength(0);
  });

  it('adds the folder once to the built paths it sends when mapping fails', async () => {
    vi.doMock(MAPPER, () => ({
      mapErrorFramesInProcess: () => Promise.reject(new Error('disk failure')),
    }));
    const { reportNextError } = await import('./next.js');
    reportNextError(
      appError(),
      {},
      {},
      options({ PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR: 'apps/web' }),
    );
    expect(pathsOf(await sentGroup())).toEqual([
      'apps/web/.next/server/chunks/ssr/[root-of-the-server]__boom._.js',
      `apps/web/${UNMAPPED}`,
    ]);
    expect(failures.map((error) => error.message).join()).toContain('disk failure');
  });

  it('needs no setting when the root is the repository: the paths already hold the folder', async () => {
    const { reportNextError } = await import('./next.js');
    reportNextError(appError(), {}, {}, options({}, { root: repo.root }));
    expect(pathsOf(await sentGroup())).toEqual(['apps/web/lib/thrower.ts', `apps/web/${UNMAPPED}`]);
  });
});
