import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { onlyOutputPending } from './auto-start.js';
import { createSamplerController, type AgentSample } from './sampler-controller.js';

const INTERVAL_MS = 30;

describe('sampler controller — skipped samples', () => {
  it('takes no sample while skipSample says so, and the next one covers the skipped time', async () => {
    const samples: AgentSample[] = [];
    let skipping = true;
    const skipSample = vi.fn(() => skipping);
    const controller = createSamplerController((sample) => samples.push(sample), { skipSample });
    try {
      controller.start(INTERVAL_MS);
      await vi.waitFor(() => {
        expect(skipSample).toHaveBeenCalled();
      });
      const end = performance.now() + 100;
      while (performance.now() < end) {
        // A stall during the skipped time.
      }
      const calls = skipSample.mock.calls.length;
      await vi.waitFor(() => {
        expect(skipSample.mock.calls.length).toBeGreaterThan(calls + 1);
      });
      expect(samples).toEqual([]);
      skipping = false;
      await vi.waitFor(() => {
        expect(samples.length).toBeGreaterThan(0);
      });
      // Nanoseconds: the stall is in the first sample taken.
      expect(samples[0]?.eventLoop.max).toBeGreaterThan(50_000_000);
      expect(samples[0]?.suspendedMs).toBeUndefined();
    } finally {
      controller.stop();
    }
  });

  it('still takes the first sample after a stop, and skipped time is not taken for one', async () => {
    const samples: AgentSample[] = [];
    let offsetMs = 0;
    const skipSample = vi.fn(() => true);
    const controller = createSamplerController((sample) => samples.push(sample), {
      monotonicMs: () => Math.floor(performance.now()) + offsetMs,
      idleMs: () => performance.now() + offsetMs,
      cpuMs: () => 0,
      skipSample,
    });
    try {
      controller.start(INTERVAL_MS);
      // Longer than the 1 s gap that counts as a stop.
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(skipSample).toHaveBeenCalled();
      expect(samples).toEqual([]);
      offsetMs = 4000;
      await vi.waitFor(() => {
        expect(samples).toHaveLength(1);
      });
      expect(samples[0]?.suspendedMs).toBeGreaterThanOrEqual(4000 - INTERVAL_MS);
    } finally {
      controller.stop();
    }
  });
});

describe('onlyOutputPending', () => {
  it('holds only while a write is pending and nothing else is active', async () => {
    let finish = (): void => {};
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        finish = callback;
      },
    });
    const own = (): string[] => ['FSReqPromise'];
    expect(onlyOutputPending(output, own), 'nothing to write').toBe(false);
    output.write('line\n');
    expect(onlyOutputPending(output, own)).toBe(true);
    expect(onlyOutputPending(output, () => [])).toBe(true);
    // Idle stdio, which Node lists though it keeps nothing up.
    expect(onlyOutputPending(output, () => ['PipeWrap', 'TTYWrap', 'FSReqPromise'])).toBe(true);
    // The app's own work, even of the same kind.
    expect(onlyOutputPending(output, () => ['FSReqPromise', 'FSReqPromise'])).toBe(false);
    expect(onlyOutputPending(output, () => ['FSReqPromise', 'Timeout'])).toBe(false);
    expect(onlyOutputPending(output, () => ['CloseReq', 'FSReqCallback'])).toBe(false);
    expect(onlyOutputPending(output, () => ['Timeout'])).toBe(false);
    finish();
    await vi.waitFor(() => {
      expect(onlyOutputPending(output, own)).toBe(false);
    });
  });
});
