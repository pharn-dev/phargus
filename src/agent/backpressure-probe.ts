/// <reference types="node" />
import { OutgoingMessage } from 'node:http';
import { Duplex, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { roundToNonNegativeInt } from './int.js';

/** One call site that stalled. Stall times are integer nanoseconds. */
export type BackpressureHotspot = {
  site: string;
  events: number;
  totalStall: number;
  maxStall: number;
};

/** One window of backpressure activity. Stall times are integer nanoseconds, the rest integer counts. */
export type BackpressureSample = {
  events: number;
  totalStall: number;
  maxStall: number;
  hotspots: BackpressureHotspot[];
};

export type BackpressureProbeOptions = {
  /** Maximum hotspots per sample. Defaults to 10. */
  maxHotspots?: number;
};

export type BackpressureProbe = {
  enable(): void;
  disable(): void;
  /** Read the current window, then reset so the next window starts fresh. */
  sample(): BackpressureSample;
};

const DEFAULT_MAX_HOTSPOTS = 10;
const MAX_SITES_PER_WINDOW = 256;
const OTHER_SITE = '<other>';
const STACK_LIMIT = 32;
/** Stack captures per window; later stalls in the window are named by the stream's constructor. */
const MAX_CAPTURES_PER_WINDOW = 32;

type SiteStats = { events: number; totalStall: number; maxStall: number };
type Window = {
  events: number;
  totalStall: number;
  maxStall: number;
  /** Stack captures made in this window, up to `MAX_CAPTURES_PER_WINDOW`. */
  captures: number;
  sites: Map<string, SiteStats>;
};
type OpenStall = { start: bigint; site: string };

function saturatingAdd(a: number, b: number): number {
  return Math.min(a + b, Number.MAX_SAFE_INTEGER);
}

function emptyWindow(): Window {
  return { events: 0, totalStall: 0, maxStall: 0, captures: 0, sites: new Map() };
}

// ---- Prototype wrap --------------------------------------------------------------------------
//
// `write()` is patched on three prototypes, because Node copies the Writable methods onto
// `Duplex.prototype` at bootstrap and `http.OutgoingMessage` has its own `write`:
//   - `Writable.prototype`        → Writable subclasses, `fs.WriteStream`
//   - `Duplex.prototype`          → `net.Socket`, `tls.TLSSocket`, `Duplex`, `Transform`, `PassThrough`
//   - `OutgoingMessage.prototype` → `http.ServerResponse`, `http.ClientRequest`
//
// The wrappers run inside every write of the host:
//   - They are installed once, by the first probe enabled, and never removed. While no probe is
//     enabled they are inert: they call the original with the same `this` and arguments and return
//     its result. A wrapper someone installs on top keeps working.
//   - A wrapper never throws into the host: observers run under try/catch and failures are reported.
//   - One copy of Pharn Node Diagnostics patches: the agent starts once per process (`auto-start.ts`), and only
//     the agent creates a probe.

/** The stream whose `write()` returned false: a Writable, a Duplex or an `http.OutgoingMessage`. */
type Observable = NodeJS.EventEmitter;
type WriteFn = (this: unknown, ...args: unknown[]) => unknown;
type Observer = (stream: Observable, wrapper: WriteFn) => void;

/** The enabled probes. Empty means every wrapper is a pass-through. */
const observers = new Set<Observer>();
/** Streams the probe ignores, such as the agent's own export destination. */
const excluded = new WeakSet<object>();
let installed = false;
/** `OutgoingMessage.write` calls in progress; a socket stall inside one is the message's stall. */
let suppress = 0;
const reported = new Set<string>();

export function excludeFromBackpressure(stream: object): void {
  excluded.add(stream);
}

/** Report a probe failure once per kind, as a process warning. */
function report(kind: string, error: unknown): void {
  if (reported.has(kind)) {
    return;
  }
  reported.add(kind);
  const message = error instanceof Error ? error.message : String(error);
  process.emitWarning(
    `backpressure probe ${kind} failed: ${message} (further ${kind} failures are not reported)`,
    'PharnNodeDiagnosticsBackpressureWarning',
  );
}

const FRAME = /^\s*at (?:.*? \()?(.+?):(\d+):\d+\)?\s*$/;

/**
 * Return `file:line` for the first stack frame that is not Node-internal, native, anonymous or in
 * `skipFiles`. The first line of the stack (the message) is ignored. Returns undefined when no frame remains.
 */
function siteFromStack(stack: string, skipFiles: ReadonlySet<string>): string | undefined {
  const lines = stack.split('\n');
  for (let i = 1; i < lines.length; i += 1) {
    const match = FRAME.exec(lines[i] ?? '');
    if (match === null) {
      continue;
    }
    let file = match[1] ?? '';
    const line = match[2] ?? '';
    if (file.startsWith('node:') || file.startsWith('internal/')) {
      continue;
    }
    if (file.startsWith('file://')) {
      try {
        file = fileURLToPath(file);
      } catch {
        // A malformed file URL is kept as written; it still names a site.
      }
    }
    if (file === 'native' || file === '<anonymous>' || skipFiles.has(file)) {
      continue;
    }
    return `${file}:${line}`;
  }
  return undefined;
}

/** This module's own file as it appears in stacks, found once at load (works under ESM and CJS). */
const ownFiles: ReadonlySet<string> = (() => {
  const site = siteFromStack(new Error('probe').stack ?? '', new Set());
  if (site === undefined) {
    return new Set<string>();
  }
  return new Set<string>([site.slice(0, site.lastIndexOf(':'))]);
})();

function fallbackSite(stream: Observable): string {
  const name = stream.constructor.name;
  return name === '' ? 'Writable' : name;
}

/**
 * Capture the call site of one stall. Not cached per stream: a keep-alive socket or a shared log
 * stream is written by many call sites, and each stall is named by its own.
 */
function captureSite(stream: Observable, wrapper: WriteFn): string {
  let site: string | undefined;
  const previousLimit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = STACK_LIMIT;
    const holder: { stack?: string } = {};
    Error.captureStackTrace(holder, wrapper);
    site = siteFromStack(holder.stack ?? '', ownFiles);
  } catch {
    // Capturing a stack is best effort; the constructor name below still identifies the stream.
    site = undefined;
  } finally {
    Error.stackTraceLimit = previousLimit;
  }
  return site ?? fallbackSite(stream);
}

/**
 * Newer Node releases flush an `http.OutgoingMessage` to its socket after `write()` has returned,
 * outside the synchronous window `createWrapper` suppresses. A socket stall that belongs to a
 * message whose own stall is still open is that same stall, so it is not counted again.
 */
function isCoveredByOpenMessage(stream: Observable, open: WeakMap<object, OpenStall>): boolean {
  const message = (stream as { _httpMessage?: unknown })._httpMessage;
  return typeof message === 'object' && message !== null && open.has(message);
}

function notify(stream: unknown, wrapper: WriteFn): void {
  if (observers.size === 0 || typeof stream !== 'object' || stream === null) {
    return;
  }
  if (excluded.has(stream)) {
    return;
  }
  for (const observer of observers) {
    try {
      observer(stream as Observable, wrapper);
    } catch (error) {
      report('observer', error);
    }
  }
}

/**
 * Wrap one prototype's `write`. The named parameters keep `wrapper.length` at the original's arity
 * and `arguments` forwards exactly what the caller passed, count included. `nests` marks
 * `OutgoingMessage.write`, which writes to its socket synchronously: a socket stall inside it is
 * the message's stall, so it is counted once, on the message.
 */
function createWrapper(original: WriteFn, nests: boolean): WriteFn {
  /* eslint-disable @typescript-eslint/no-unused-vars, prefer-rest-params -- see the doc comment */
  const wrapper = nests
    ? function write(
        this: unknown,
        chunk: unknown,
        encoding?: unknown,
        callback?: unknown,
      ): unknown {
        suppress += 1;
        let result: unknown;
        try {
          result = Reflect.apply(original, this, arguments);
        } finally {
          suppress -= 1;
        }
        if (result === false && suppress === 0) {
          notify(this, wrapper);
        }
        return result;
      }
    : function write(
        this: unknown,
        chunk: unknown,
        encoding?: unknown,
        callback?: unknown,
      ): unknown {
        const result: unknown = Reflect.apply(original, this, arguments);
        if (result === false && suppress === 0) {
          notify(this, wrapper);
        }
        return result;
      };
  /* eslint-enable @typescript-eslint/no-unused-vars, prefer-rest-params */
  Object.defineProperty(wrapper, 'length', { value: original.length, configurable: true });
  return wrapper;
}

function patchTarget(target: object, nests: boolean): void {
  const holder = target as { write?: unknown };
  try {
    const original = holder.write;
    if (typeof original === 'function') {
      holder.write = createWrapper(original as WriteFn, nests);
    }
  } catch (error) {
    // A frozen prototype (for example under --frozen-intrinsics) cannot be patched; leave it alone.
    report('install', error);
  }
}

function install(): void {
  if (installed) {
    return;
  }
  installed = true;
  patchTarget(Writable.prototype, false);
  patchTarget(Duplex.prototype, false);
  patchTarget(OutgoingMessage.prototype, true);
}

// ---- Probe -----------------------------------------------------------------------------------

export function createBackpressureProbe(options: BackpressureProbeOptions = {}): BackpressureProbe {
  const maxHotspots = options.maxHotspots ?? DEFAULT_MAX_HOTSPOTS;
  if (!Number.isSafeInteger(maxHotspots) || maxHotspots <= 0) {
    throw new RangeError(`maxHotspots must be a positive safe integer, got ${String(maxHotspots)}`);
  }

  let window = emptyWindow();
  let enabled = false;
  const open = new WeakMap<object, OpenStall>();

  const statsFor = (site: string): SiteStats => {
    let key = site;
    let stats = window.sites.get(key);
    if (stats === undefined) {
      if (window.sites.size >= MAX_SITES_PER_WINDOW) {
        key = OTHER_SITE;
        stats = window.sites.get(key);
      }
      if (stats === undefined) {
        stats = { events: 0, totalStall: 0, maxStall: 0 };
        window.sites.set(key, stats);
      }
    }
    return stats;
  };

  const observe: Observer = (stream, wrapper) => {
    if (open.has(stream) || isCoveredByOpenMessage(stream, open)) {
      return;
    }
    // A stack capture costs microseconds, so a window pays for at most MAX_CAPTURES_PER_WINDOW.
    let site: string;
    if (window.captures < MAX_CAPTURES_PER_WINDOW) {
      window.captures += 1;
      site = captureSite(stream, wrapper);
    } else {
      site = fallbackSite(stream);
    }
    open.set(stream, { start: process.hrtime.bigint(), site });
    window.events = saturatingAdd(window.events, 1);
    const stats = statsFor(site);
    stats.events = saturatingAdd(stats.events, 1);

    // A stall ends with whichever comes first: 'drain', 'finish' (the stream was ended, so no
    // 'drain' follows, as with `res.write(big); res.end()`) or 'close' (destroyed mid-stall).
    const settle = (): void => {
      stream.removeListener('drain', settle);
      stream.removeListener('finish', settle);
      stream.removeListener('close', settle);
      const stall = open.get(stream);
      open.delete(stream);
      if (stall === undefined || !enabled) {
        return;
      }
      const duration = roundToNonNegativeInt(Number(process.hrtime.bigint() - stall.start));
      window.totalStall = saturatingAdd(window.totalStall, duration);
      window.maxStall = Math.max(window.maxStall, duration);
      const siteStats = statsFor(stall.site);
      siteStats.totalStall = saturatingAdd(siteStats.totalStall, duration);
      siteStats.maxStall = Math.max(siteStats.maxStall, duration);
    };
    stream.once('drain', settle);
    stream.once('finish', settle);
    stream.once('close', settle);
  };

  return {
    enable(): void {
      if (enabled) {
        return;
      }
      enabled = true;
      window = emptyWindow();
      observers.add(observe);
      install();
    },
    disable(): void {
      if (!enabled) {
        return;
      }
      enabled = false;
      observers.delete(observe);
    },
    sample(): BackpressureSample {
      const hotspots: BackpressureHotspot[] = [...window.sites.entries()]
        .map(([site, stats]) => ({ site, ...stats }))
        .sort(
          (a, b) =>
            b.totalStall - a.totalStall ||
            b.events - a.events ||
            (a.site < b.site ? -1 : a.site > b.site ? 1 : 0),
        )
        .slice(0, maxHotspots);
      const result: BackpressureSample = {
        events: window.events,
        totalStall: window.totalStall,
        maxStall: window.maxStall,
        hotspots,
      };
      window = emptyWindow();
      return result;
    },
  };
}
