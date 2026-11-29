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

  it('a stall in a callback due with a tick, run right after it, lands in the first sample after the stall', async () => {
    const samples: AgentSample[] = [];
    let armed = false;
    let endedAt = 0;
    const controller = createSamplerController((sample) => samples.push(sample));
    // Created right after start(), with the same interval: it runs right after each tick. On its
    // first run it schedules a 300 ms stall with the same delay, so the stall is due with the next
    // tick and runs right after it, before the histogram's own timer can fire. A tick that read
    // (and reset) the histogram right there dropped the stall.
    controller.start(50);
    const observer = setInterval(() => {
      if (!armed) {
        armed = true;
        setTimeout(() => {
          const end = Date.now() + 300;
          while (Date.now() < end) {
            // spin
          }
          endedAt = Date.now();
        }, 50);
      }
    }, 50);
    const after = (): AgentSample | undefined =>
      endedAt === 0 ? undefined : samples.find((sample) => sample.timestamp >= endedAt);
    try {
      for (let i = 0; i < 500 && after() === undefined; i += 1) {
        await delay(5);
      }
      const delayed = after();
      expect(delayed?.suspendedMs).toBeUndefined();
      expect(delayed?.eventLoop.max).toBeGreaterThanOrEqual(250_000_000);
    } finally {
      clearInterval(observer);
      controller.stop();
    }
  });

  it('a stall that begins right after a tick, before its read, lands in the first sample after the stall', async () => {
    const samples: AgentSample[] = [];
    let armed = false;
    let endedAt = 0;
    const controller = createSamplerController((sample) => samples.push(sample));
    // Created right after start(), with the same interval: it runs right after each tick, so its
    // 300 ms stall begins between the tick and the read the tick scheduled.
    controller.start(50);
    const observer = setInterval(() => {
      if (!armed && samples.length > 0) {
        armed = true;
        const end = Date.now() + 300;
        while (Date.now() < end) {
          // spin
        }
        endedAt = Date.now();
      }
    }, 50);
    const after = (): AgentSample | undefined =>
      endedAt === 0 ? undefined : samples.find((sample) => sample.timestamp >= endedAt);
    try {
      for (let i = 0; i < 500 && after() === undefined; i += 1) {
        await delay(5);
      }
      const delayed = after();
      expect(delayed?.suspendedMs).toBeUndefined();
      expect(delayed?.eventLoop.max).toBeGreaterThanOrEqual(250_000_000);
    } finally {
      clearInterval(observer);
      controller.stop();
    }
  });

  it('stop() right after a tick cancels the read that tick scheduled', async () => {
    const samples: AgentSample[] = [];
    let stopped = false;
    const controller = createSamplerController((sample) => samples.push(sample));
    controller.start(50);
    // Runs right after each tick (created right after start(), same interval): stops the
    // controller between the tick and the read it scheduled.
    const observer = setInterval(() => {
      if (!stopped) {
        stopped = true;
        controller.stop();
      }
    }, 50);
    try {
      for (let i = 0; i < 100 && !stopped; i += 1) {
        await delay(5);
      }
      await delay(80);
      expect(stopped).toBe(true);
      expect(samples).toEqual([]);
    } finally {
      clearInterval(observer);
      controller.stop();
    }
  });

  it('an interval of 20 ms or less reads in the tick, one sample per tick', async () => {
    const samples: AgentSample[] = [];
    const controller = createSamplerController((sample) => samples.push(sample));
    const startedAt = Date.now();
    controller.start(5);
    await delay(200);
    controller.stop();
    const elapsed = Date.now() - startedAt;
    // A read put 20 ms after each tick would give at most one sample per 20 ms.
    expect(samples.length).toBeGreaterThan(Math.floor(elapsed / 20) + 1);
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
