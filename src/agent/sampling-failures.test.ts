import { mkdtemp, rm } from 'node:fs/promises';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sampleAllocations } from './allocation-sampler.js';
import { takeHeapSnapshot } from './heap-snapshot.js';

// The failure paths of the two on-demand memory calls: each rejects with a message that names the
// package, keeps the cause, and leaves the next call free to run.

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sampleAllocations failures', () => {
  it('rejects options that are not an object', async () => {
    await expect(sampleAllocations(null as never)).rejects.toThrow(
      new TypeError('pharn-node-diagnostics: sampleAllocations options must be an object'),
    );
  });

  it('rejects with the cause when the session cannot connect, and can run again', async () => {
    const cause = new Error('no inspector');
    vi.spyOn(Session.prototype, 'connect').mockImplementationOnce(() => {
      throw cause;
    });
    const failure: unknown = await sampleAllocations({ durationMs: 1 }).catch((e: unknown) => e);
    expect(failure).toMatchObject({
      message: 'pharn-node-diagnostics: allocation sampling failed: no inspector',
      cause,
    });
    await expect(sampleAllocations({ durationMs: 1 })).resolves.toBeInstanceOf(Array);
  });

  it('rejects when only the cleanup failed', async () => {
    const cause = new Error('still attached');
    const disconnect = Reflect.get(Session.prototype, 'disconnect') as (this: Session) => void;
    vi.spyOn(Session.prototype, 'disconnect').mockImplementationOnce(function (this: Session) {
      disconnect.call(this);
      throw cause;
    });
    const failure: unknown = await sampleAllocations({ durationMs: 1 }).catch((e: unknown) => e);
    expect(failure).toMatchObject({
      message: 'pharn-node-diagnostics: allocation sampling cleanup failed: still attached',
      cause,
    });
  });
});

describe('takeHeapSnapshot failures', () => {
  it('rejects a missing or empty dir', async () => {
    for (const options of [null, {}, { dir: '' }]) {
      await expect(takeHeapSnapshot(options as never)).rejects.toThrow(
        new TypeError(
          'pharn-node-diagnostics: takeHeapSnapshot requires options.dir to be a non-empty string',
        ),
      );
    }
  });

  it('rejects with the file and the cause when V8 cannot write it', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pharn-node-diagnostics-snapshot-fail-'));
    try {
      const cause = new Error('disk full');
      vi.spyOn(v8, 'writeHeapSnapshot').mockImplementationOnce(() => {
        throw cause;
      });
      const failure = (await takeHeapSnapshot({ dir }).catch((e: unknown) => e)) as Error;
      expect(failure.message).toContain(
        `pharn-node-diagnostics: heap snapshot write failed: ${path.join(dir, 'pharn-node-diagnostics-')}`,
      );
      expect(failure.cause).toBe(cause);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
