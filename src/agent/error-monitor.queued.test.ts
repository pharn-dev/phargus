import type * as Fs from 'node:fs';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createFdOutput } from './auto-start.js';
import { writeLineSync } from './error-monitor.js';

// On Windows with stdout a pipe the agent writes stdout through its own asynchronous fd writer
// (auto-start.ts, `createFdOutput`). An uncaught error that came while that writer still held a
// sample line used to queue its error line behind the sample, so the line was lost when the process
// exited right after (CORE-549 made this frequent: samples are now written at the same moment an
// app's timer is likely to throw). These tests put sample bytes in the writer at the moment of the
// throw on every OS: no Windows pipe and no timing needed.

type WriteCallback = (err: NodeJS.ErrnoException | null, written: number) => void;
type WriteArgs = [number, Buffer, number, number, null, WriteCallback];
type WriteHook = (args: WriteArgs, actual: (...args: WriteArgs) => void) => void;

const probe = vi.hoisted(() => ({ writeHook: undefined as WriteHook | undefined }));

// The fd writer's asynchronous `write` can be intercepted; every other fs call is the real one.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  const realWrite = actual.write as unknown as (...args: WriteArgs) => void;
  const write = (...args: WriteArgs): void => {
    const hook = probe.writeHook;
    if (hook === undefined) {
      realWrite(...args);
      return;
    }
    hook(args, realWrite);
  };
  const mocked = { ...actual, write };
  return { ...mocked, default: mocked };
});

const dir = mkdtempSync(join(tmpdir(), 'pharn-node-diagnostics-error-queued-'));
const fds: number[] = [];

afterEach(() => {
  probe.writeHook = undefined;
});

// Descriptors stay open until the end, so a later test never reuses the number of one that a
// failed test's writer may still write to.
afterAll(() => {
  for (const fd of fds.splice(0)) closeSync(fd);
  rmSync(dir, { recursive: true, force: true });
});

function openAppend(name: string): { file: string; fd: number } {
  const file = join(dir, name);
  const fd = openSync(file, 'a');
  fds.push(fd);
  return { file, fd };
}

function linesIn(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
}

const SAMPLE = `${JSON.stringify({ type: 'sample', pad: 'x'.repeat(4096) })}\n`;
const SPAN = `${JSON.stringify({ type: 'span', pad: 'y'.repeat(512) })}\n`;
const ERROR_LINE = `${JSON.stringify({ type: 'error', class: 'TypeError' })}\n`;

describe('an uncaught error line with sample bytes queued in the fd writer', () => {
  it('is on the descriptor, whole, when writeLineSync returns; every queued line is written once, whole', async () => {
    const { file, fd } = openAppend('queued.ndjson');
    const out = createFdOutput(fd);
    out.write(SAMPLE); // in flight on the thread pool: its callback cannot run before we return
    out.write(SPAN); // waits in the stream's buffer behind it
    expect(out.writableLength).toBe(SAMPLE.length + SPAN.length);

    writeLineSync({ output: 'stdout', stdout: out, includeMessage: false }, ERROR_LINE);

    // The process may exit right here: the error line must already be on the descriptor.
    expect(linesIn(file)).toContain(ERROR_LINE.trimEnd());

    out.end();
    await finished(out);
    // The in-flight sample lands before or after the error line, never inside it; nothing is
    // written twice and no line is cut.
    expect(linesIn(file).sort()).toEqual(
      [SAMPLE, SPAN, ERROR_LINE].map((line) => line.trimEnd()).sort(),
    );
  });

  it('is queued behind a line the writer has only part-written, so it never cuts into it', async () => {
    const { file, fd } = openAppend('part-written.ndjson');
    let release: (() => void) | undefined;
    let calls = 0;
    probe.writeHook = (args, actual): void => {
      const [writeFd, buffer, offset, length, position, callback] = args;
      if (writeFd !== fd) {
        actual(...args);
        return;
      }
      calls += 1;
      if (calls === 1) {
        // A short write: only the first 10 bytes of the sample reach the descriptor.
        actual(writeFd, buffer, offset, Math.min(length, 10), position, callback);
        return;
      }
      if (calls === 2) {
        // The rest of the sample is held on the thread pool until the test releases it.
        release = (): void => {
          actual(writeFd, buffer, offset, length, position, callback);
        };
        return;
      }
      actual(writeFd, buffer, offset, length, position, callback);
    };
    const out = createFdOutput(fd);
    out.write(SAMPLE);
    await vi.waitFor(() => {
      expect(release).toBeDefined();
    });
    expect(readFileSync(file, 'utf8')).toBe(SAMPLE.slice(0, 10));

    writeLineSync({ output: 'stdout', stdout: out, includeMessage: false }, ERROR_LINE);
    // Writing now would land inside the half-written sample line.
    expect(readFileSync(file, 'utf8')).toBe(SAMPLE.slice(0, 10));

    release?.();
    out.end();
    await finished(out);
    expect(readFileSync(file, 'utf8')).toBe(SAMPLE + ERROR_LINE);
  });
});
