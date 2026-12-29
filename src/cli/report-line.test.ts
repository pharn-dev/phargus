import { afterEach, expect, it, vi } from 'vitest';
import { writeLine } from './report.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it('writeLine writes one prefixed line on stderr', () => {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  writeLine('ready');
  expect(write.mock.calls).toEqual([['pharn-node-diagnostics: ready\n']]);
});
