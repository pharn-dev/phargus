import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, cliEnv, repoRoot, RUN_TIMEOUT_MS, tempDir } from '../../test/support.js';

// The sampler's timers do not keep the process up, but a pending file operation does, and they fire
// meanwhile. With an output slower than the interval there was always a next line to write, and a
// process whose app had ended never exited.

const CJS_ENTRY = join(repoRoot, 'dist', 'cjs', 'agent', 'auto.js');
const INTERVAL_MS = 20;
const APP_MS = 600;
/** Longer than the two samples a file of 1024 bytes holds take to arrive. */
const SLOW_MS = 100;

afterAll(cleanup, 60_000);

const dir = tempDir('pharn-node-diagnostics-slow-exit-');

function write(name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
}

// Loaded before the agent: every rotation takes SLOW_MS, and `renames` counts them. The time is spent
// in the thread pool, as a slow file operation's is, and not on a timer, which would count as the app's.
const SLOW_RENAME = write(
  'slow-rename.cjs',
  `const fs = require('node:fs/promises');
const { pbkdf2 } = require('node:crypto');
const { rename } = fs;
globalThis.renames = 0;
fs.rename = async (from, to) => {
  globalThis.renames += 1;
  const end = performance.now() + ${String(SLOW_MS)};
  while (performance.now() < end) {
    await new Promise((resolve) => pbkdf2('a', 'b', 5000, 32, 'sha256', resolve));
  }
  await rename(from, to);
};
`,
);

const APP = write(
  'app.cjs',
  `setTimeout(() => {
  console.log(JSON.stringify({ renames: globalThis.renames }));
  process.on('exit', () => {
    console.log(JSON.stringify({ renames: globalThis.renames }));
  });
}, ${String(APP_MS)});
`,
);

describe('agent — an output file slower than the sampling interval', () => {
  it('samples while the app runs, and lets the process exit once the app has ended', () => {
    const output = join(dir, 'out.ndjson');
    const child = spawnSync(
      process.execPath,
      ['--require', SLOW_RENAME, '--require', CJS_ENTRY, APP],
      {
        cwd: dir,
        env: cliEnv({
          PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
          PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: String(INTERVAL_MS),
          PHARN_NODE_DIAGNOSTICS_OUTPUT_MAX_BYTES: '1024',
        }),
        encoding: 'utf8',
        timeout: RUN_TIMEOUT_MS,
      },
    );
    expect(child.error, `${String(child.error)}\nstdout:\n${child.stdout}`).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(child.stderr).toBe('');
    // The slow output did not stop the sampling while the app ran: more lines were waiting when it
    // ended than the rotation in flight had room for, and they were written before the exit.
    const [atEnd, atExit] = child.stdout
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { renames: number }).renames);
    expect(atEnd).toBeGreaterThan(1);
    expect(atExit).toBeGreaterThan((atEnd ?? 0) + 1);
    const text = readFileSync(output, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
  }, 60_000);
});
