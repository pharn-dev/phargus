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
/** How long a rotation takes: longer than the two samples a file of 1024 bytes holds take to arrive. */
const SLOW_MS = 100;
/** The app runs until this many samples were taken during the first rotation: four files' worth. */
const SAMPLES_WHILE_SLOW = 8;
/** The app gives up waiting for them after this long, so a missing sample fails and does not hang. */
const APP_DEADLINE_MS = 15_000;

afterAll(cleanup, 60_000);

const dir = tempDir('pharn-node-diagnostics-slow-exit-');

function write(name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source);
  return file;
}

// Loaded before the agent. `renames` counts the rotations, and `samples` the agent's samples (each reads
// the memory usage once). Every rotation takes SLOW_MS, and the first also lasts until the app has
// ended. The time is spent in the thread pool, as a slow file operation's is, and not on a timer, which
// would count as the app's.
const SLOW_RENAME = write(
  'slow-rename.cjs',
  `const fs = require('node:fs/promises');
const { pbkdf2 } = require('node:crypto');
const { rename } = fs;
const { memoryUsage } = process;
globalThis.renames = 0;
globalThis.samples = 0;
process.memoryUsage = () => {
  globalThis.samples += 1;
  return memoryUsage();
};
fs.rename = async (from, to) => {
  globalThis.renames += 1;
  globalThis.samplesAtFirstRename ??= globalThis.samples;
  const end = performance.now() + ${String(SLOW_MS)};
  while (performance.now() < end || !globalThis.appEnded) {
    await new Promise((resolve) => pbkdf2('a', 'b', 5000, 32, 'sha256', resolve));
  }
  await rename(from, to);
};
`,
);

// The app runs until it has what it waits for, not for a set time: the agent starts after the app does,
// and how long that and each file operation take differs between machines.
const APP = write(
  'app.cjs',
  `const deadline = performance.now() + ${String(APP_DEADLINE_MS)};
function run() {
  const { renames, samples, samplesAtFirstRename = samples } = globalThis;
  const samplesWhileSlow = samples - samplesAtFirstRename;
  if (samplesWhileSlow < ${String(SAMPLES_WHILE_SLOW)} && performance.now() < deadline) {
    setTimeout(run, ${String(INTERVAL_MS)});
    return;
  }
  globalThis.appEnded = true;
  console.log(JSON.stringify({ renames, samplesWhileSlow }));
  process.on('exit', () => {
    console.log(JSON.stringify({ renames: globalThis.renames }));
  });
}
run();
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
    // The slow output did not stop the sampling while the app ran: samples kept coming while the first
    // rotation was in flight, and the lines that waited for it were written before the exit.
    const [atEnd, atExit] = child.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { renames: number; samplesWhileSlow?: number });
    expect(atEnd?.samplesWhileSlow).toBeGreaterThanOrEqual(SAMPLES_WHILE_SLOW);
    expect(atEnd?.renames).toBe(1);
    expect(atExit?.renames).toBeGreaterThan(2);
    const text = readFileSync(output, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
  }, 60_000);
});
