import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { cleanup, tempDir } from '../../test/support.js';
import { openRules } from './rules.js';

// CORE-1324: how a rule file is read. The rest of `--rules` is in serve-rules.integration.test.ts.

const LIMIT = 1024 * 1024;

/** A file that grows past the limit right after its size is looked at. */
const GROWS = 'grows.js';
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const file = await actual.open(...args);
      const path = String(args[0]);
      if (path.endsWith(GROWS)) {
        const stats = await file.stat();
        file.stat = (() => {
          appendFileSync(path, ' '.repeat(LIMIT));
          return Promise.resolve(stats);
        }) as typeof file.stat;
      }
      return file;
    }) as typeof actual.open,
  };
});
void fsPromises;

afterAll(cleanup, 60_000);

describe('reading a rule file', () => {
  it('refuses a file that grows past 1 MiB after its check', async () => {
    const path = join(tempDir('pharn-node-diagnostics-rules-'), GROWS);
    writeFileSync(path, 'return [];');
    await expect(openRules([path])).rejects.toThrow(`${path}: over the limit of 1 MiB`);
  });

  it('takes a file of exactly 1 MiB', async () => {
    const path = join(tempDir('pharn-node-diagnostics-rules-'), 'full.js');
    writeFileSync(path, 'return [];'.padEnd(LIMIT));
    const opened = await openRules([path]);
    await opened.close();
    expect(opened.rules.map(({ id }) => id)).toEqual(['full']);
  }, 60_000);

  // Windows has no mkfifo.
  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO without waiting for a writer',
    async () => {
      const path = join(tempDir('pharn-node-diagnostics-rules-'), 'fifo.js');
      execFileSync('mkfifo', [path]);
      await expect(openRules([path])).rejects.toThrow(`${path}: not a regular file`);
    },
    5_000,
  );
});
