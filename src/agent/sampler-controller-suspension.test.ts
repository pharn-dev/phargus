import { describe, expect, it } from 'vitest';
import { createSamplerController, type AgentSample } from './sampler-controller.js';

// The controller reads its clocks through options here, so a freeze can be simulated in-process:
// the monotonic clock jumps between two ticks, and the event loop's idle time jumps with it (a
// process stopped while waiting for I/O) or stands still (a callback that ran all along), and so
// does the CPU time (a callback spinning on the CPU) or not (a stopped process).

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSamples(samples: AgentSample[], count: number): Promise<void> {
  for (let i = 0; i < 500 && samples.length < count; i += 1) {
    await delay(5);
  }
  expect(samples.length).toBeGreaterThanOrEqual(count);
}

describe('sampler controller — suspensions', () => {
  it('a tick after a frozen gap carries suspendedMs and zero event-loop figures; the next tick does not', async () => {
    const samples: AgentSample[] = [];
    let offsetMs = 0;
    let idleOffsetMs = 0;
    const controller = createSamplerController((sample) => samples.push(sample), {
      monotonicMs: () => Math.floor(performance.now()) + offsetMs,
      idleMs: () => performance.eventLoopUtilization().idle + idleOffsetMs,
    });
    try {
      controller.start(20);
      await waitForSamples(samples, 1);
      // A busy wait before the freeze, so the histogram holds a real delay the freeze must drop.
      const end = Date.now() + 60;
      while (Date.now() < end) {
        // spin
      }
      offsetMs = 4000;
      idleOffsetMs = 4000;
      const before = samples.length;
      await waitForSamples(samples, before + 2);
      const resumed = samples[before] as AgentSample;
      expect(resumed.suspendedMs).toBeGreaterThanOrEqual(4000 - 20);
      expect(Number.isSafeInteger(resumed.suspendedMs)).toBe(true);
      expect(resumed.eventLoop).toEqual({ min: 0, max: 0, mean: 0, p50: 0, p99: 0 });
      const next = samples[before + 1] as AgentSample;
      expect(next.suspendedMs).toBeUndefined();
      expect(samples[0]?.suspendedMs).toBeUndefined();
    } finally {
      controller.stop();
    }
  });

  it('a late tick the event loop spent busy is reported as event-loop delay, not a suspension', async () => {
    const samples: AgentSample[] = [];
    let offsetMs = 0;
    const controller = createSamplerController((sample) => samples.push(sample), {
      monotonicMs: () => Math.floor(performance.now()) + offsetMs,
      idleMs: () => performance.eventLoopUtilization().idle,
    });
    try {
      controller.start(20);
      await waitForSamples(samples, 1);
      offsetMs = 4000;
      const before = samples.length;
      await waitForSamples(samples, before + 1);
      expect(samples[before]?.suspendedMs).toBeUndefined();
    } finally {
      controller.stop();
    }
  });

  it('a late tick the process spent on CPU is event-loop delay even when the idle time jumped', async () => {
    const samples: AgentSample[] = [];
    let offsetMs = 0;
    const controller = createSamplerController((sample) => samples.push(sample), {
      monotonicMs: () => Math.floor(performance.now()) + offsetMs,
      idleMs: () => performance.eventLoopUtilization().idle + offsetMs,
      cpuMs: () => offsetMs,
    });
    try {
      controller.start(20);
      await waitForSamples(samples, 1);
      offsetMs = 4000;
      const before = samples.length;
      await waitForSamples(samples, before + 1);
      expect(samples[before]?.suspendedMs).toBeUndefined();
    } finally {
      controller.stop();
    }
  });

  it('a restart measures the gap from start(), not from the tick before stop()', async () => {
    const samples: AgentSample[] = [];
    let offsetMs = 0;
    const controller = createSamplerController((sample) => samples.push(sample), {
      monotonicMs: () => Math.floor(performance.now()) + offsetMs,
      idleMs: () => performance.eventLoopUtilization().idle + offsetMs,
    });
    try {
      controller.start(20);
      await waitForSamples(samples, 1);
      controller.stop();
      offsetMs = 60_000;
      const before = samples.length;
      controller.start(20);
      await waitForSamples(samples, before + 1);
      expect(samples[before]?.suspendedMs).toBeUndefined();
    } finally {
      controller.stop();
    }
  });

  it('by default it reads the process clocks and an idle process is never suspended', async () => {
    const samples: AgentSample[] = [];
    const controller = createSamplerController((sample) => samples.push(sample));
    try {
      controller.start(20);
      await waitForSamples(samples, 3);
    } finally {
      controller.stop();
    }
    expect(samples.every((sample) => sample.suspendedMs === undefined)).toBe(true);
  });
});
