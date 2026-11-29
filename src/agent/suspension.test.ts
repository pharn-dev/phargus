import { describe, expect, it } from 'vitest';
import { MIN_SUSPENSION_GAP_MS, SUSPENSION_GAP_INTERVALS, suspendedMsOf } from './suspension.js';

// A tick that comes late has two possible causes: the event loop was busy (a real stall, which the
// histogram must report), or the process was not running at all (SIGSTOP, a paused container, a
// suspended serverless instance), which is no stall. A process stopped while it waits for I/O
// spends the whole stop with its event loop idle and uses no CPU; a busy loop is never idle.

describe('suspendedMsOf — telling a frozen process from a busy one', () => {
  it('an on-time or slightly late tick is no suspension', () => {
    expect(suspendedMsOf(1000, 1000, 1000, 0)).toBe(0);
    expect(suspendedMsOf(1250, 1000, 1250, 0)).toBe(0);
    expect(suspendedMsOf(100, 100, 100, 0)).toBe(0);
  });

  it('a gap above max(5 intervals, 1 s), mostly idle and with little CPU, is a suspension of gap minus interval', () => {
    expect(suspendedMsOf(10_000, 1000, 9_990, 2)).toBe(9000);
    expect(suspendedMsOf(3100, 100, 3090, 5)).toBe(3000);
  });

  it('a gap at or below the bound is never a suspension, so a 1.5 s stall at the default interval stays event-loop delay', () => {
    expect(SUSPENSION_GAP_INTERVALS).toBe(5);
    expect(MIN_SUSPENSION_GAP_MS).toBe(1000);
    // Default interval 1000 ms: the bound is 5 s.
    expect(suspendedMsOf(2500, 1000, 2500, 0)).toBe(0);
    expect(suspendedMsOf(5000, 1000, 5000, 0)).toBe(0);
    expect(suspendedMsOf(5001, 1000, 5001, 0)).toBe(4001);
    // A small interval: the bound is the 1 s floor, not 5 intervals.
    expect(suspendedMsOf(1000, 50, 1000, 0)).toBe(0);
    expect(suspendedMsOf(1001, 50, 1001, 0)).toBe(951);
  });

  it('a long gap the event loop spent running a callback is a stall, even with little CPU (a throttled host)', () => {
    // A 6 s synchronous loop at the default interval: above the bound, idle only before it began.
    expect(suspendedMsOf(6000, 1000, 900, 1000)).toBe(0);
    // Idle for exactly half the gap is still a stall; just over half is a suspension.
    expect(suspendedMsOf(6000, 1000, 3000, 0)).toBe(0);
    expect(suspendedMsOf(6000, 1000, 3001, 0)).toBe(5000);
    // A 1.5 s loop at a 100 ms interval passes the 1 s bound and is still a stall.
    expect(suspendedMsOf(1600, 100, 95, 250)).toBe(0);
  });

  it('a long gap the process spent on CPU is a stall, even when the idle time says otherwise', () => {
    expect(suspendedMsOf(1600, 100, 1600, 1500)).toBe(0);
    // CPU for exactly half the gap is still a stall; just under half is a suspension.
    expect(suspendedMsOf(6000, 1000, 6000, 3000)).toBe(0);
    expect(suspendedMsOf(6000, 1000, 6000, 2999)).toBe(5000);
  });

  it('a malformed reading is no suspension', () => {
    expect(suspendedMsOf(-5000, 1000, 0, 0)).toBe(0);
    expect(suspendedMsOf(10_000, 1000, -1, 0)).toBe(0);
    expect(suspendedMsOf(Number.NaN, 1000, 0, 0)).toBe(0);
    expect(suspendedMsOf(10_000, 1000, Number.NaN, 0)).toBe(0);
    expect(suspendedMsOf(10_000, 1000, 10_000, Number.NaN)).toBe(0);
  });
});
