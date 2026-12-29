import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { readCommit } from '../agent/commit.js';
import { errorSignature } from '../collector/error-signature.js';
import { PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE } from '../shared/pharn-key.js';
import {
  buildPharnPayload,
  buildPharnPayloadV2,
  schemaVersionOf,
  type PharnError,
  type PharnGroupInput,
  type PharnSchemaVersion,
} from './payload.js';
import { createPharnSender, type PharnSender } from './sender.js';

// What the in-process reporters of the pharn.dev link share (CORE-1140, CORE-1142): the key rule, the
// failure report, the instance's request count, the errors waiting to be sent, and the one send that
// carries both. An error leaves at once; its repeats within a second leave together, as one group
// with their count, and so does what the in-flight limit held back. A failure worth another attempt
// puts the errors back and pauses sending. A serverless function has no timer it can rely on past
// that second, so what waits through a pause leaves with the first error or counted request after
// it. Counts alone leave with the next send, or with a counted request at most once a minute.
// `flush` waits for the sends in flight, for a function that is frozen once its handler returns.
// Importing this file starts nothing: no sampler, no request tracing, no timer.

export { PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE };
/** The intake address, for a test intake, as `pharn-node-diagnostics serve` reads it. */
export const PHARN_URL_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_PHARN_URL';
/** The version of the body, as `pharn-node-diagnostics serve` reads it. */
export const PHARN_SCHEMA_VERSION_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION';

/** How long counts wait for an error send before a counted request sends them on their own, in ms. */
export const COUNT_FLUSH_MS = 60_000;

/** Sends that may be in flight at once in this process; errors past it wait for a later send. */
export const MAX_IN_FLIGHT = 10;
/** How long repeats of an error wait to leave as one group, in ms. */
export const COALESCE_MS = 1000;
/** Different errors held at once; one past it is not sent, and that is reported. */
export const MAX_HELD_ERRORS = 50;
/**
 * How long sending pauses after a failure worth another attempt, in ms. A 429's usable `retry-after`
 * replaces it.
 */
export const DEFAULT_PAUSE_MS = 5000;
/** The longest pause taken from a `retry-after`, in ms. */
export const MAX_PAUSE_MS = 60_000;

const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Random bytes for a batch id. Asynchronous on purpose: Next.js aborts a Cache Components prerender
 * that calls `randomUUID` or the synchronous `randomBytes`.
 */
const randomBytesAsync = promisify(randomBytes);

/** Where `@vercel/functions` finds the request's `waitUntil`; set by the platform, absent elsewhere. */
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');

/**
 * Where the instance's state lives: on `globalThis`, because a bundler can give `instrumentation.ts`
 * and each route their own copy of this module, and the ESM and CJS builds are two copies as well.
 */
const SHARED_STATE = Symbol.for('pharn-node-diagnostics.pharn.inProcess');

/** How often an error was seen and when, in epoch ms. */
type Seen = Pick<PharnGroupInput, 'count' | 'firstSeen' | 'lastSeen'>;

/**
 * One error and its repeats, waiting for a send. A count of 0 means it was sent in the open window:
 * the entry stays until the window closes, so a repeat is recognised. With no window open a sent
 * entry is removed at once.
 */
type Held = Seen & {
  link: Link;
  /** Builds the error to send. Called once per send, on the send's own turn of the event loop. */
  errorOf: () => Promise<PharnError>;
};

type SharedState = {
  /** Requests counted and not yet taken by a send. */
  requests: number;
  /** `performance.now()` of the first of them, or of the last send they started on their own. */
  since: number;
  /** True after a process warning, until a send succeeds: one warning per failure streak. */
  warned: boolean;
  /** The same for a call of `onError`, so a warning (`countRequest`'s) never uses up that call. */
  calledBack: boolean;
  /** The errors held, by intake, key and identity: at most MAX_HELD_ERRORS. */
  errors: Map<string, Held>;
  /** Sends started and not yet ended. `flush` waits for them. */
  sends: Set<Promise<void>>;
  /** `performance.now()` before which no send starts: set by a failure worth another attempt. */
  pausedUntil: number;
  /**
   * The open coalescing window; `closed` resolves once the sends its end started have ended. `end`
   * closes it before its timer does.
   */
  window: { closed: Promise<void>; timer: NodeJS.Timeout; end: () => void } | undefined;
};

type LinkGlobal = {
  [REQUEST_CONTEXT]?: { get?: () => { waitUntil?: (promise: Promise<unknown>) => void } };
  [SHARED_STATE]?: SharedState;
};

/** The options every in-process reporter takes: where to send, with which key, and how to fail. */
export type InProcessOptions = {
  /** The key from pharn.dev. Default: `PHARN_NODE_DIAGNOSTICS_PHARN_KEY`. Without a key nothing is sent. */
  key?: string;
  /**
   * The key used where `VERCEL_ENV` is set and is not `production` (a preview or development
   * deployment). Default: `PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY`. Without it nothing is sent there: a preview
   * runs a commit that CI did not test, and its errors belong in their own environment on pharn.dev.
   */
  previewKey?: string;
  /** The intake. Default: `PHARN_NODE_DIAGNOSTICS_PHARN_URL`, else `DEFAULT_PHARN_URL`. */
  url?: string;
  /** Per-request timeout in ms (default 5000). */
  timeoutMs?: number;
  /** The version of the body, 1 or 2. Default: `PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION`, else 1. */
  schemaVersion?: PharnSchemaVersion;
  /**
   * The environment the key, address, schema version, commit, `VERCEL_ENV` and
   * `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR` are read from (default `process.env`).
   */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Called with the first failure after a success (or after the start), and not again until a send
   * succeeds. The message names the intake's origin, never the key. Default: a process warning.
   */
  onError?: (error: Error) => void;
};

/** An opened link: a sender for this deployment's key, the body it sends, and the commit it runs. */
export type Link = {
  readonly sender: PharnSender;
  readonly schemaVersion: PharnSchemaVersion;
  readonly commit: string | undefined;
  readonly onError: ((error: Error) => void) | undefined;
  /**
   * The intake and key: a send takes only errors held for its own, so none reaches another
   * workspace. It holds the key, so it is never logged or put in a message.
   */
  readonly to: string;
};

function sharedState(): SharedState {
  return ((globalThis as LinkGlobal)[SHARED_STATE] ??= {
    requests: 0,
    since: 0,
    warned: false,
    calledBack: false,
    errors: new Map(),
    sends: new Set(),
    pausedUntil: 0,
    window: undefined,
  });
}

/**
 * Reports a failure to `onError`, or as a process warning without one or when it throws: each at most
 * once per failure streak. Never throws.
 */
export function report(message: string, onError: ((error: Error) => void) | undefined): void {
  const state = sharedState();
  const error = new Error(`pharn.dev link: ${message}`);
  if (onError !== undefined) {
    if (state.calledBack) return;
    state.calledBack = true;
    try {
      onError(error);
      return;
    } catch {
      // The callback threw; fall through so the failure is never silent.
    }
  }
  if (state.warned) return;
  state.warned = true;
  try {
    process.emitWarning(error);
  } catch {
    // Reporting must never throw into the app.
  }
}

/** Hands `promise` to the request's `waitUntil`, when the platform offers one. */
export function handToWaitUntil(promise: Promise<void>): void {
  try {
    const context = (globalThis as LinkGlobal)[REQUEST_CONTEXT]?.get?.();
    if (typeof context?.waitUntil === 'function') context.waitUntil(promise);
  } catch {
    // A broken platform global: the send still runs on its own.
  }
}

/** The key for this deployment, or undefined when the link is off here. */
function keyOf(options: InProcessOptions): string | undefined {
  const env = options.env ?? process.env;
  const vercelEnv = env['VERCEL_ENV'];
  const preview = vercelEnv !== undefined && vercelEnv !== '' && vercelEnv !== 'production';
  const key = preview
    ? (options.previewKey ?? env[PHARN_PREVIEW_KEY_VARIABLE])
    : (options.key ?? env[PHARN_KEY_VARIABLE]);
  return key === '' ? undefined : key;
}

/**
 * The link for `options`, or undefined without a key. Throws for a bad key, address or schema
 * version, naming the option but never its value.
 */
export function openLink(options: InProcessOptions): Link | undefined {
  const key = keyOf(options);
  if (key === undefined) return undefined;
  const env = options.env ?? process.env;
  const url = options.url ?? env[PHARN_URL_VARIABLE];
  const schemaVersion = schemaVersionOf(
    options.schemaVersion ?? env[PHARN_SCHEMA_VERSION_VARIABLE],
  );
  const sender = createPharnSender({
    key,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(url === undefined || url === '' ? {} : { url }),
  });
  return {
    sender,
    schemaVersion,
    commit: readCommit(env).commit,
    onError: options.onError,
    to: `${url ?? ''}\n${key}`,
  };
}

function canSend(state: SharedState, now = performance.now()): boolean {
  return state.sends.size < MAX_IN_FLIGHT && now >= state.pausedUntil;
}

/** Adds `more` to `seen`. The clock may have stepped back between the two. */
function addSeen(seen: Seen, more: Seen): void {
  seen.count += more.count;
  seen.firstSeen = Math.min(seen.firstSeen, more.firstSeen);
  seen.lastSeen = Math.max(seen.lastSeen, more.lastSeen);
}

/** Holds `more` under `key`, or returns false when MAX_HELD_ERRORS other errors wait to be sent. */
function hold(errors: Map<string, Held>, key: string, more: Held): boolean {
  const held = errors.get(key);
  if (held !== undefined && held.count > 0) {
    addSeen(held, more);
    return true;
  }
  if (held === undefined && errors.size >= MAX_HELD_ERRORS) {
    const sent = [...errors].find(([, { count }]) => count === 0);
    if (sent === undefined) return false;
    errors.delete(sent[0]);
  }
  errors.set(key, more);
  return true;
}

/** Starts one send for each intake and key that errors wait for, as far as sending is possible. */
function sendHeld(state: SharedState): Promise<void>[] {
  const sends: Promise<void>[] = [];
  for (const { link, count } of state.errors.values()) {
    if (!canSend(state)) break;
    // The send takes every error of its link: the ones after it are gone or have a count of 0.
    if (count > 0) sends.push(startSend(link));
  }
  return sends;
}

/** Opens the window in which repeats of an error are counted. Its end sends them. */
function openWindow(state: SharedState): NonNullable<SharedState['window']> {
  let close: (sends: Promise<void>) => void;
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const end = (): void => {
    clearTimeout(timer);
    state.window = undefined;
    const sends = sendHeld(state);
    for (const [key, { count }] of state.errors) if (count === 0) state.errors.delete(key);
    close(Promise.all(sends).then(() => undefined));
  };
  const timer = setTimeout(end, COALESCE_MS);
  // Nothing waits for it yet.
  timer.unref();
  return { closed, timer, end };
}

/**
 * Takes one error to send: at once when it is the first of its `identity` in the open window, else
 * with the window's end or, when the in-flight limit or a pause holds it back, with a later
 * send. What carries it is handed to `waitUntil`. `errorOf` builds the error when it is sent; until
 * then it is what this process keeps, so it must not hold on to the error value or its stack.
 */
export function holdError(
  link: Link,
  identity: string,
  timestamp: number,
  errorOf: () => Promise<PharnError>,
): void {
  const state = sharedState();
  const key = `${link.to}\n${identity}`;
  const atOnce = state.window === undefined || !state.errors.has(key);
  const more: Held = { link, count: 1, firstSeen: timestamp, lastSeen: timestamp, errorOf };
  let fits = hold(state.errors, key, more);
  if (!fits && canSend(state)) {
    // Full of repeats, or of what a pause held back: they leave now, which makes room.
    for (const send of sendHeld(state)) handToWaitUntil(send);
    fits = hold(state.errors, key, more);
  }
  if (!fits) {
    report(
      `${String(MAX_HELD_ERRORS)} different errors are waiting to be sent; an error was not sent`,
      link.onError,
    );
    return;
  }
  const window = (state.window ??= openWindow(state));
  if (atOnce && canSend(state)) {
    handToWaitUntil(startSend(link));
    return;
  }
  // The process stays up for an error the window's end sends.
  window.timer.ref();
  handToWaitUntil(window.closed);
}

/**
 * The groups of the errors one send took. Errors whose stacks differ can be one group once their
 * frames are mapped, so equal groups are added up here.
 */
async function groupsOf(taken: readonly Held[]): Promise<PharnGroupInput[]> {
  const groups = new Map<string, PharnGroupInput>();
  for (const { count, firstSeen, lastSeen, errorOf } of taken) {
    const error = await errorOf();
    const { signature } = errorSignature(error);
    const key = JSON.stringify([signature, error.origin, error.code, error.commit]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { error, count, firstSeen, lastSeen });
    else addSeen(group, { count, firstSeen, lastSeen });
  }
  return [...groups.values()];
}

/**
 * Starts one request with the requests counted so far and the errors held for the link's intake and
 * key. They are taken now; building the groups and the first `fetch` call (which loads Node's HTTP
 * client) run on the next turn of the event loop, outside the caller. After a failure worth another
 * attempt (a network error, a timeout, a 5xx, a 408 or a 429) both go back and sending pauses; any
 * other failure loses them. A request that timed out after the intake took it is sent again, so it
 * is counted twice. A send that ends starts the next one for errors the in-flight limit held back,
 * and its promise covers that one too. The promise never rejects, a failure is reported, and the
 * caller decides who waits for it.
 */
export function startSend(link: Link): Promise<void> {
  const { sender, schemaVersion, commit, onError } = link;
  const state = sharedState();
  const { requests } = state;
  state.requests = 0;
  const taken: [key: string, held: Held][] = [];
  for (const [key, held] of state.errors) {
    if (held.count === 0 || held.link.to !== link.to) continue;
    taken.push([key, { ...held }]);
    // Only an open window needs the entry, to recognise a repeat.
    if (state.window === undefined) state.errors.delete(key);
    else held.count = 0;
  }
  const send: Promise<void> = new Promise<void>((done) => setImmediate(done))
    .then(async () => {
      const groups = await groupsOf(taken.map(([, held]) => held));
      // The builder leaves out a count of 0: an app that counts nothing sends no `traffic`.
      const traffic = [{ ...(commit === undefined ? {} : { commit }), requests, dropped: 0 }];
      const payload =
        schemaVersion === 1
          ? buildPharnPayload(groups, undefined, traffic)
          : buildPharnPayloadV2(
              groups,
              (await randomBytesAsync(16)).toString('hex'),
              // This process is the app.
              process.versions.node,
              traffic,
            );
      if (payload === undefined) {
        report('the payload cannot be sent', onError);
        return;
      }
      const result = await sender.send(payload);
      if (result.ok) {
        state.warned = false;
        state.calledBack = false;
        return;
      }
      let { reason } = result;
      if (result.retry) {
        // Worth another attempt: what the request took goes back. The pause also keeps the `finally`
        // below from sending it again at once.
        state.requests += requests;
        const pauseMs = Math.max(result.retryAfterMs ?? DEFAULT_PAUSE_MS, COALESCE_MS);
        state.pausedUntil = Math.max(
          state.pausedUntil,
          performance.now() + Math.min(pauseMs, MAX_PAUSE_MS),
        );
        let lost = 0;
        for (const [key, held] of taken) if (!hold(state.errors, key, held)) lost += held.count;
        if (lost > 0) {
          reason += `; ${String(MAX_HELD_ERRORS)} other errors are waiting, so ${String(lost)} of its errors will not be sent`;
        }
      }
      report(reason, onError);
    })
    .catch((failure: unknown) => {
      // `send` never rejects; kept so a broken platform `fetch` is still reported.
      report(`sending to ${sender.origin} failed: ${String(failure)}`, onError);
    })
    .finally(async () => {
      // First: at the in-flight limit this send's place is what lets the next one start.
      state.sends.delete(send);
      // An open window sends what is held when it closes. After a failure worth another attempt the
      // pause stops this.
      if (state.window === undefined) await Promise.all(sendHeld(state));
    });
  state.sends.add(send);
  return send;
}

/**
 * Sends what is held now, closing an open window early, and resolves once every send in flight has
 * ended, or after `withinMs` when that is given. For a function that is frozen once its handler
 * returns. Never rejects, and starts no timer when nothing is in flight. It does not wait for a pause
 * to end: errors held through one leave with a later invocation.
 */
export async function flush(withinMs?: number): Promise<void> {
  const state = sharedState();
  // Not awaited here: each send is in `state.sends` once it has started.
  if (state.window === undefined) void sendHeld(state);
  else state.window.end();
  if (state.sends.size === 0) return;
  const ended = Promise.all([...state.sends]);
  if (withinMs === undefined) {
    await ended;
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, withinMs);
  });
  await Promise.race([ended, late]);
  clearTimeout(timer);
}

/** Counts one request for the link of `options`, as `countRequest` describes. Never throws. */
export function count(options: InProcessOptions): void {
  try {
    if (process.env['NEXT_PHASE'] === 'phase-production-build' || keyOf(options) === undefined) {
      return;
    }
    const state = sharedState();
    // Not `Date.now()`: Next.js aborts a Cache Components prerender that reads it.
    const now = performance.now();
    if (state.requests === 0) state.since = now;
    state.requests += 1;
    if (!canSend(state, now)) return;
    if (now - state.since < COUNT_FLUSH_MS) {
      // What a pause held back leaves now, with the counts. An open window sends it when it closes:
      // sending here too would be one request per request in a burst of errors.
      if (state.window === undefined) {
        for (const send of sendHeld(state)) handToWaitUntil(send);
      }
      return;
    }
    // Before anything can fail, so a bad key or a failed send also waits a minute.
    state.since = now;
    const link = openLink(options);
    if (link !== undefined) handToWaitUntil(startSend(link));
  } catch (failure) {
    // A bad key, address or schema version: the message names the option, never its value.
    report(
      failure instanceof Error ? failure.message : 'counting a request failed',
      options.onError,
    );
  }
}

/**
 * Count one request this function instance serves, so pharn.dev has an error rate for the commit.
 * Call it once per request, first thing in a route handler, a Server Action or a page rendered per
 * request. Two calls in one request count it twice: a Server Action's, and that of the page it
 * renders again. Synchronous, starts no timer and never throws. The count is sent with the next
 * `reportNextError`, or on its own by a request counted a minute or more after the first unsent one
 * (through the platform's `waitUntil` when there is one): never one network request per request.
 * Errors that waited through a pause leave with the first request counted after it, and the count
 * goes with them.
 *
 * It takes no options: the key, address, schema version and commit come from the environment, as
 * `reportNextError` reads them by default. An error's send takes the unsent counts to its own key, address and
 * commit, so options passed to `reportNextError` must match the environment. Without a key (or, on
 * a Vercel preview, without a preview key) and during `next build` nothing is counted.
 */
export function countRequest(): void {
  count({});
}
