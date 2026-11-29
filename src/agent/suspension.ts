/** A gap between two sampler ticks counts as a suspension only above this many intervals ... */
export const SUSPENSION_GAP_INTERVALS = 5;
/** ... and only above this many milliseconds. */
export const MIN_SUSPENSION_GAP_MS = 1000;

/**
 * How long the process was stopped between two sampler ticks, in whole milliseconds, or 0 when it
 * was not. Two things make a tick late: a busy event loop (a real stall) or a process that did not
 * run at all (SIGSTOP, a paused container, a suspended serverless instance). A gap is a suspension
 * when all three hold:
 *
 * - it is longer than max(SUSPENSION_GAP_INTERVALS × intervalMs, MIN_SUSPENSION_GAP_MS), so timer
 *   jitter and short stalls never count;
 * - the event loop spent more than half of it idle, waiting for I/O. A process stopped while it
 *   waits is idle all through the stop, as libuv measures it on the wall clock; a loop running a
 *   callback is not, whether the callback spins, blocks on a synchronous call or waits for a CPU
 *   share on a crowded or throttled host (where CPU time alone would call it a stop);
 * - the process used less CPU time than half of it. A stopped process uses none. This guards the
 *   platforms where libuv's idle time does not see a busy callback (it did not on Windows).
 *
 * `gapMs` is the monotonic time since the previous tick, `idleMs` the event loop's idle time and
 * `cpuMs` the process's user plus system CPU time over it, all whole milliseconds. Integer math.
 */
export function suspendedMsOf(
  gapMs: number,
  intervalMs: number,
  idleMs: number,
  cpuMs: number,
): number {
  const boundMs = Math.max(SUSPENSION_GAP_INTERVALS * intervalMs, MIN_SUSPENSION_GAP_MS);
  if (!(gapMs > boundMs) || !(idleMs * 2 > gapMs) || !(cpuMs * 2 < gapMs)) {
    return 0;
  }
  return gapMs - intervalMs;
}
