/// <reference types="node" />
import { performance } from 'node:perf_hooks';
import { createBackpressureProbe, type BackpressureSample } from './backpressure-probe.js';
import {
  createEventLoopSampler,
  DEFAULT_RESOLUTION_MS,
  type EventLoopSample,
} from './event-loop-sampler.js';
import { createGcSampler, type GcSample } from './gc-sampler.js';
import { sampleMemory, type MemorySample } from './memory-sampler.js';
import { suspendedMsOf } from './suspension.js';

export type AgentSample = {
  /** Integer milliseconds since the epoch. */
  timestamp: number;
  eventLoop: EventLoopSample;
  memory: MemorySample;
  gc: GcSample;
  backpressure: BackpressureSample;
  /**
   * Present only on the first sample after the process was stopped (SIGSTOP, a paused container,
   * a suspended serverless instance, a debugger stop): how long it was stopped, in integer
   * milliseconds (the gap since the previous tick minus the interval). Such a sample's `eventLoop`
   * figures are all 0, because the histogram's own timer was late by the whole stop.
   */
  suspendedMs?: number;
};

export type SamplerController = {
  start(intervalMs: number): void;
  stop(): void;
};

export type SamplerControllerOptions = {
  /**
   * Called when a tick fails (taking a sample or `onSample` threw). The controller keeps ticking.
   * Defaults to a process warning (`PharnNodeDiagnosticsSamplerWarning`) on the first failure of each run of
   * consecutive failures.
   */
  onError?: (error: unknown) => void;
  /** A monotonic clock in whole milliseconds; defaults to `process.hrtime`. Tests replace it. */
  monotonicMs?: () => number;
  /**
   * The event loop's cumulative idle time in milliseconds; defaults to
   * `performance.eventLoopUtilization().idle`. Tests replace it.
   */
  idleMs?: () => number;
  /** User plus system CPU time of the process in milliseconds; defaults to `process.cpuUsage`. */
  cpuMs?: () => number;
  /**
   * Asked when a sample is due: true leaves it out, and the next sample taken covers its time too.
   * The first sample after a stop of the process is never left out. Defaults to never.
   */
  skipSample?: () => boolean;
};

/** How long after a tick the controller reads its samplers: two event-loop histogram intervals. */
const READ_DELAY_MS = 2 * DEFAULT_RESOLUTION_MS;

/** How many times a read waits READ_DELAY_MS more for the histogram's timer to record. */
const MAX_READ_PUT_OFFS = 10;

/** The event-loop figures of a window the process spent stopped: none, like an empty histogram. */
const NO_EVENT_LOOP: EventLoopSample = Object.freeze({ min: 0, max: 0, mean: 0, p50: 0, p99: 0 });

// The same clock the event-loop histogram measures delay with (uv_hrtime), so whatever it counts
// as delay shows in the gap too.
function hrtimeMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function loopIdleMs(): number {
  return performance.eventLoopUtilization().idle;
}

function processCpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

function warn(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.emitWarning(`sampler tick failed: ${message}`, 'PharnNodeDiagnosticsSamplerWarning');
}

export function createSamplerController(
  onSample: (sample: AgentSample) => void,
  options: SamplerControllerOptions = {},
): SamplerController {
  const {
    onError,
    monotonicMs = hrtimeMs,
    idleMs = loopIdleMs,
    cpuMs = processCpuMs,
    skipSample = () => false,
  } = options;
  const eventLoop = createEventLoopSampler();
  const gc = createGcSampler();
  const backpressure = createBackpressureProbe();
  let timer: NodeJS.Timeout | undefined;
  let pending: NodeJS.Timeout | undefined;
  /** When the pending read is due, on `monotonicMs`, and how often it was put off. */
  let readDueMs = 0;
  let readPutOffs = 0;
  /** The histogram's record count when the tick ran, or when a late read saw a stall just end. */
  let countMark = 0;
  let failing = false;
  let tickIntervalMs = 0;
  let lastTickMs = 0;
  let lastIdleMs = 0;
  let lastCpuMs = 0;

  const reportFailure = (error: unknown): void => {
    let unreported = error;
    if (onError !== undefined) {
      try {
        onError(error);
        return;
      } catch (handlerError) {
        unreported = handlerError;
      }
    }
    // Warn once per run of consecutive failures, so a tick that keeps failing does not flood stderr.
    if (!failing) {
      warn(unreported);
    }
  };

  // Reading the event-loop histogram resets it, and a reset also clears the timestamp its own
  // timer measures the next delay from. So a read that runs after a stall but before that timer
  // has fired again, and so recorded the stall, drops the stall. Node runs an overdue timer right
  // after the callback that stalled, in the same pass, so a tick does not read at once: it notes
  // the histogram's record count and schedules the read READ_DELAY_MS later. The read waits
  // READ_DELAY_MS more, at most MAX_READ_PUT_OFFS times, until the histogram has recorded since
  // the tick; a read that runs late follows a stall that began after the tick, so it notes the
  // count again and waits for a record after that stall. Waiting on the record, not on a delay,
  // holds with coarse timers too (about 15.6 ms on Windows). With an interval of READ_DELAY_MS or
  // less the tick reads at once: the 10 ms histogram is too coarse for it, and waits would skip
  // ticks.
  const scheduleRead = (): void => {
    readDueMs = monotonicMs() + READ_DELAY_MS;
    pending = setTimeout(onReadDue, READ_DELAY_MS);
    pending.unref();
  };

  // Never throws: an uncaught exception from a timer would take the host process down.
  const onReadDue = (): void => {
    pending = undefined;
    try {
      if (readPutOffs < MAX_READ_PUT_OFFS) {
        // Late by more than READ_DELAY_MS: a stall ran; a coarse timer alone is late by less.
        const late = monotonicMs() - readDueMs > READ_DELAY_MS;
        if (late || eventLoop.count() <= countMark) {
          if (late) {
            countMark = eventLoop.count();
          }
          readPutOffs += 1;
          scheduleRead();
          return;
        }
      }
    } catch (error) {
      reportFailure(error);
      failing = true;
      return;
    }
    takeSample();
  };

  // Never throws, like onReadDue.
  const takeSample = (): void => {
    try {
      const nowMs = monotonicMs();
      const nowIdleMs = idleMs();
      const nowCpuMs = cpuMs();
      const suspendedMs = suspendedMsOf(
        nowMs - lastTickMs,
        tickIntervalMs,
        Math.floor(nowIdleMs - lastIdleMs),
        Math.floor(nowCpuMs - lastCpuMs),
      );
      lastTickMs = nowMs;
      lastIdleMs = nowIdleMs;
      lastCpuMs = nowCpuMs;
      if (suspendedMs === 0 && skipSample()) {
        return;
      }
      // Read (and so reset) the histogram either way: after a stop it holds the stop, not a stall.
      const loop = eventLoop.sample();
      onSample({
        timestamp: Date.now(),
        eventLoop: suspendedMs === 0 ? loop : { ...NO_EVENT_LOOP },
        memory: sampleMemory(),
        gc: gc.sample(),
        backpressure: backpressure.sample(),
        ...(suspendedMs === 0 ? {} : { suspendedMs }),
      });
      failing = false;
    } catch (error) {
      reportFailure(error);
      failing = true;
    }
  };

  const tick = (): void => {
    if (tickIntervalMs <= READ_DELAY_MS) {
      takeSample();
      return;
    }
    if (pending === undefined) {
      try {
        countMark = eventLoop.count();
        readPutOffs = 0;
        scheduleRead();
      } catch (error) {
        reportFailure(error);
        failing = true;
      }
    }
  };

  return {
    start(intervalMs: number): void {
      if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
        throw new RangeError(
          `intervalMs must be a positive safe integer, got ${String(intervalMs)}`,
        );
      }
      if (timer !== undefined) {
        return;
      }
      failing = false;
      tickIntervalMs = intervalMs;
      lastTickMs = monotonicMs();
      lastIdleMs = idleMs();
      lastCpuMs = cpuMs();
      eventLoop.enable();
      gc.enable();
      backpressure.enable();
      timer = setInterval(tick, intervalMs);
      timer.unref();
    },
    stop(): void {
      if (timer === undefined) {
        return;
      }
      clearInterval(timer);
      timer = undefined;
      clearTimeout(pending);
      pending = undefined;
      eventLoop.disable();
      gc.disable();
      backpressure.disable();
    },
  };
}
