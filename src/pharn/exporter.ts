import { randomBytes } from 'node:crypto';
import type { ErrorRecord } from '../agent/error-record.js';
import type { CollectorListener } from '../collector/collector.js';
import { createCommitRequestCounter } from '../collector/commit-requests.js';
import { errorSignature } from '../collector/error-signature.js';
import {
  buildPharnPayload,
  buildPharnPayloadV2,
  MAX_PAYLOAD_GROUPS,
  schemaVersionOf,
  type PharnGroupInput,
  type PharnPayload,
  type PharnPayloadV2,
  type PharnSchemaVersion,
} from './payload.js';
import { createPharnSender, type PharnSenderOptions } from './sender.js';

export type PharnExporterOptions = PharnSenderOptions & {
  /**
   * How often the errors and request counts seen so far are sent, as one request, in ms
   * (default 10000).
   */
  intervalMs?: number;
  /** Requests waiting to be sent; when full, the oldest is dropped (default 10). */
  maxQueue?: number;
  /** Extra attempts after a network error, a timeout, a 5xx, a 408 or a 429 (default 3). */
  retries?: number;
  /** Wait before the first retry, doubled for each later one, in ms (default 1000). */
  backoffMs?: number;
  /** After a 401 or 403, how long no request is sent, in ms (default 300000, five minutes). */
  unauthorizedBackoffMs?: number;
  /** How long `close()` waits for the last requests before it aborts them, in ms (default 2000). */
  closeTimeoutMs?: number;
  /**
   * The version of the body: 1 (default, `production-errors.v1.json`) or 2
   * (`production-errors.v2.json`).
   */
  schemaVersion?: PharnSchemaVersion;
  /**
   * The runtime sent with each request. Default: with version 1 this process's Node.js version, with
   * version 2 the app's, from the agent's header line, left out until a header line named one.
   */
  runtime?: PharnPayload['runtime'];
  /**
   * Called with the first failure after a success (or after the start), and not again until a
   * request succeeds. The message names the intake's origin, never the key or the path.
   * Default: a process warning.
   */
  onError?: (error: Error) => void;
};

export type PharnExporter = {
  /**
   * For `collector.subscribe(exporter.listener)`: reads every error the collector records, and
   * counts each commit's requests from its spans and windows.
   */
  readonly listener: CollectorListener;
  /** Scheme, host and port of the intake. */
  readonly origin: string;
  /** Errors the intake accepted (a 2xx answer), counted in their groups. */
  readonly sent: number;
  /**
   * Errors not delivered: a new group past MAX_PAYLOAD_GROUPS in one interval, a group the payload
   * cannot carry, a request dropped from a full queue, refused, or still failing after its retries,
   * and errors still waiting or arriving at `close()`.
   */
  readonly dropped: number;
  /**
   * Requests (not errors) the intake accepted that carried error groups but not one in-app frame,
   * so none of their errors can be matched to a line of the repository. A request with request
   * counts only is not one.
   */
  readonly noInAppFrames: number;
  /** Sends the errors seen so far and resolves once the queue is empty or paused. Never rejects. */
  flush(): Promise<void>;
  /** Stops the interval, sends what is left for at most `closeTimeoutMs`, drops the rest. */
  close(): Promise<void>;
};

const DEFAULTS = {
  intervalMs: 10_000,
  maxQueue: 10,
  retries: 3,
  backoffMs: 1000,
  unauthorizedBackoffMs: 300_000,
  closeTimeoutMs: 2000,
};

type Queued = { payload: PharnPayload | PharnPayloadV2; errors: number };

function positive(name: string, value: number, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`pharn: ${name} must be a safe integer of at least ${String(min)}`);
  }
  return value;
}

function saturatingAdd(a: number, b: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, a + b);
}

/** True when the body carries errors and none of them has an in-app frame. */
function hasNoInAppFrame({ groups }: Pick<PharnPayload, 'groups'>): boolean {
  return groups.length > 0 && groups.every(({ frames }) => frames.every((frame) => !frame.inApp));
}

/**
 * The collector listener of the pharn.dev link: groups the errors of each interval by signature,
 * origin, code and commit, counts each commit's requests (its spans, and the spans the agent
 * dropped), and sends one request per interval through a bounded drop-oldest queue,
 * one request at a time, with retries and backoff. Memory is bounded by MAX_PAYLOAD_GROUPS groups
 * per interval plus `maxQueue` requests and the one in flight. `listener.error` is synchronous and
 * never waits on the network. Created only with a key: there is no exporter without one.
 */
export function createPharnExporter(options: PharnExporterOptions): PharnExporter {
  const sender = createPharnSender(options);
  const intervalMs = positive('intervalMs', options.intervalMs ?? DEFAULTS.intervalMs, 1);
  const maxQueue = positive('maxQueue', options.maxQueue ?? DEFAULTS.maxQueue, 1);
  const retries = positive('retries', options.retries ?? DEFAULTS.retries, 0);
  const backoffMs = positive('backoffMs', options.backoffMs ?? DEFAULTS.backoffMs, 0);
  const unauthorizedBackoffMs = positive(
    'unauthorizedBackoffMs',
    options.unauthorizedBackoffMs ?? DEFAULTS.unauthorizedBackoffMs,
    0,
  );
  const closeTimeoutMs = positive(
    'closeTimeoutMs',
    options.closeTimeoutMs ?? DEFAULTS.closeTimeoutMs,
    0,
  );
  const schemaVersion = schemaVersionOf(options.schemaVersion);
  const { runtime, onError } = options;

  let groups = new Map<string, PharnGroupInput>();
  const traffic = createCommitRequestCounter();
  const queue: Queued[] = [];
  /** The app's Node.js version, from the last header line; version 2 sends it. */
  let nodeVersion: string | undefined;
  let sent = 0;
  let dropped = 0;
  let noInAppFrames = 0;
  let closed = false;
  let closing: Promise<void> | undefined;
  /** True after a reported failure, until a request succeeds: a failure streak is reported once. */
  let failing = false;
  /** No request starts before this time (epoch ms): set by a 401 or 403. */
  let pausedUntil = 0;
  let resumeTimer: NodeJS.Timeout | undefined;
  let draining: Promise<void> | undefined;
  /** Aborted when `close()` gives up: cancels the request in flight and any backoff wait. */
  const abort = new AbortController();

  const drop = (count: number): void => {
    dropped = saturatingAdd(dropped, count);
  };

  function report(message: string): void {
    if (failing) return;
    failing = true;
    const error = new Error(`pharn.dev link: ${message}`);
    if (onError !== undefined) {
      try {
        onError(error);
        return;
      } catch {
        // The callback threw; fall through so the failure is never silent.
      }
    }
    process.emitWarning(error);
  }

  function record(error: ErrorRecord): void {
    if (closed) {
      drop(1);
      return;
    }
    const { signature } = errorSignature(error);
    const key = [signature, error.origin, error.code ?? '', error.commit ?? ''].join('\u0000');
    const group = groups.get(key);
    if (group !== undefined) {
      group.count = saturatingAdd(group.count, 1);
      group.firstSeen = Math.min(group.firstSeen, error.timestamp);
      group.lastSeen = Math.max(group.lastSeen, error.timestamp);
      return;
    }
    if (groups.size >= MAX_PAYLOAD_GROUPS) {
      drop(1);
      return;
    }
    // Only the fields a payload may carry are kept.
    const { class: className, code, origin, frames, commit } = error;
    groups.set(key, {
      error: {
        class: className,
        origin,
        frames,
        ...(code === undefined ? {} : { code }),
        ...(commit === undefined ? {} : { commit }),
      },
      count: 1,
      firstSeen: error.timestamp,
      lastSeen: error.timestamp,
    });
  }

  /**
   * Ends the interval: its groups and request counts become one queued request. An interval with
   * requests and no error is still sent, so the receiver can tell a healthy commit from a silent
   * one; an interval with neither sends nothing.
   */
  function cut(): void {
    const requests = traffic.take();
    if (groups.size === 0 && requests.length === 0) return;
    const inputs = [...groups.values()];
    groups = new Map();
    const total = inputs.reduce((sum, group) => saturatingAdd(sum, group.count), 0);
    // Built once: every attempt sends this body, so its batch id too.
    const payload =
      schemaVersion === 1
        ? buildPharnPayload(inputs, runtime, requests)
        : buildPharnPayloadV2(
            inputs,
            randomBytes(16).toString('hex'),
            runtime?.version ?? nodeVersion,
            requests,
          );
    const carried =
      payload === undefined
        ? 0
        : payload.groups.reduce((sum, group) => saturatingAdd(sum, group.count), 0);
    drop(total - carried);
    if (payload === undefined) return;
    queue.push({ payload, errors: carried });
    if (queue.length > maxQueue) drop(queue.shift()?.errors ?? 0);
  }

  /** Waits `ms`, or less when `close()` gives up. Never rejects. */
  function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      abort.signal.addEventListener('abort', done, { once: true });
    });
  }

  async function deliver(item: Queued): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const result = await sender.send(item.payload, abort.signal);
      if (result.ok) {
        sent = saturatingAdd(sent, item.errors);
        if (hasNoInAppFrame(item.payload)) noInAppFrames = saturatingAdd(noInAppFrames, 1);
        failing = false;
        return;
      }
      if (result.retry && attempt < retries && !abort.signal.aborted) {
        await wait(backoffMs * 2 ** attempt);
        if (!abort.signal.aborted) continue;
      }
      drop(item.errors);
      if (result.unauthorized) {
        pausedUntil = Date.now() + unauthorizedBackoffMs;
        report(`${result.reason}; no request for ${String(unauthorizedBackoffMs)}ms`);
      } else {
        report(result.reason);
      }
      return;
    }
  }

  /** Sends queued requests one after another until the queue is empty, paused or aborted. */
  async function drainLoop(): Promise<void> {
    while (queue.length > 0 && !abort.signal.aborted) {
      const remaining = pausedUntil - Date.now();
      if (remaining > 0) {
        if (!closed && resumeTimer === undefined) {
          resumeTimer = setTimeout(() => {
            resumeTimer = undefined;
            void kick();
          }, remaining);
          resumeTimer.unref();
        }
        return;
      }
      await deliver(queue.shift() as Queued);
    }
  }

  /** Starts the drain loop unless one runs; at most one request is ever in flight. */
  function kick(): Promise<void> {
    if (draining === undefined) {
      const loop = drainLoop();
      draining = loop;
      // Never rejects: `deliver` turns every outcome into a counter.
      void loop.finally(() => {
        if (draining === loop) draining = undefined;
      });
    }
    return draining;
  }

  /** Resolves once the queue is empty, paused or aborted and nothing is in flight. */
  async function settle(): Promise<void> {
    // A request queued while a loop was ending is picked up by the next one.
    while (queue.length > 0 && Date.now() >= pausedUntil && !abort.signal.aborted) {
      await kick();
    }
    await draining;
  }

  const interval = setInterval(() => {
    cut();
    void kick();
  }, intervalMs);
  interval.unref();

  async function shutdown(): Promise<void> {
    closed = true;
    clearInterval(interval);
    clearTimeout(resumeTimer);
    cut();
    const drained = settle().then(() => true);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), closeTimeoutMs);
    });
    const done = await Promise.race([drained, deadline]);
    clearTimeout(timer);
    if (!done) {
      abort.abort();
      await drained;
    }
    // Requests still queued (a paused link, or a deadline that passed) are dropped.
    for (const item of queue.splice(0)) drop(item.errors);
  }

  return {
    listener: {
      header: (header) => {
        if (closed || schemaVersion === 1 || header.nodeVersion === nodeVersion) return;
        // A body names one runtime: what came before this process goes in a request of its own.
        cut();
        nodeVersion = header.nodeVersion;
      },
      error: record,
      span: (span) => {
        if (!closed) traffic.span(span);
      },
      window: (window) => {
        if (!closed) traffic.window(window);
      },
    },
    origin: sender.origin,
    get sent(): number {
      return sent;
    },
    get dropped(): number {
      return dropped;
    },
    get noInAppFrames(): number {
      return noInAppFrames;
    },
    flush(): Promise<void> {
      cut();
      return settle();
    },
    close(): Promise<void> {
      closing ??= shutdown();
      return closing;
    },
  };
}
