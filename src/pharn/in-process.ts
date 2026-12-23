import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { readCommit } from '../agent/commit.js';
import { PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE } from '../shared/pharn-key.js';
import {
  buildPharnPayload,
  buildPharnPayloadV2,
  schemaVersionOf,
  type PharnGroupInput,
  type PharnSchemaVersion,
} from './payload.js';
import { createPharnSender, type PharnSender } from './sender.js';

// What the in-process reporters of the pharn.dev link share (CORE-1140): the key rule, the failure
// report, the instance's request count, and the one send that carries it. A serverless function has
// no timer it can rely on, so the count leaves with the next error or, at most once a minute, with a
// counted request. Importing this file starts nothing: no sampler, no request tracing, no timer.

export { PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE };
/** The intake address, for a test intake, as `phargus serve` reads it. */
export const PHARN_URL_VARIABLE = 'PHARGUS_PHARN_URL';
/** The version of the body, as `phargus serve` reads it. */
export const PHARN_SCHEMA_VERSION_VARIABLE = 'PHARGUS_PHARN_SCHEMA_VERSION';

/** How long counts wait for an error send before a counted request sends them on their own, in ms. */
export const COUNT_FLUSH_MS = 60_000;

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
const SHARED_STATE = Symbol.for('phargus.pharn.inProcess');

type SharedState = {
  /** Requests counted and not yet taken by a send. */
  requests: number;
  /** `performance.now()` of the first of them, or of the last send they started on their own. */
  since: number;
  /** True after a process warning, until a send succeeds: one warning per failure streak. */
  warned: boolean;
  /** The same for a call of `onError`, so a warning (`countRequest`'s) never uses up that call. */
  calledBack: boolean;
};

type LinkGlobal = {
  [REQUEST_CONTEXT]?: { get?: () => { waitUntil?: (promise: Promise<unknown>) => void } };
  [SHARED_STATE]?: SharedState;
};

/** The options every in-process reporter takes: where to send, with which key, and how to fail. */
export type InProcessOptions = {
  /** The key from pharn.dev. Default: `PHARGUS_PHARN_KEY`. Without a key nothing is sent. */
  key?: string;
  /**
   * The key used where `VERCEL_ENV` is set and is not `production` (a preview or development
   * deployment). Default: `PHARGUS_PHARN_PREVIEW_KEY`. Without it nothing is sent there: a preview
   * runs a commit that CI did not test, and its errors belong in their own environment on pharn.dev.
   */
  previewKey?: string;
  /** The intake. Default: `PHARGUS_PHARN_URL`, else `DEFAULT_PHARN_URL`. */
  url?: string;
  /** Per-request timeout in ms (default 5000). */
  timeoutMs?: number;
  /** The version of the body, 1 or 2. Default: `PHARGUS_PHARN_SCHEMA_VERSION`, else 1. */
  schemaVersion?: PharnSchemaVersion;
  /**
   * The environment the key, address, schema version, commit, `VERCEL_ENV` and
   * `PHARGUS_REPO_SUBDIR` are read from (default `process.env`).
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
};

function sharedState(): SharedState {
  return ((globalThis as LinkGlobal)[SHARED_STATE] ??= {
    requests: 0,
    since: 0,
    warned: false,
    calledBack: false,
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
  return { sender, schemaVersion, commit: readCommit(env).commit, onError: options.onError };
}

/**
 * Starts one request with the requests counted so far and the groups `groupsOf` resolves to
 * (default none). The counts are taken now; `groupsOf` and the first `fetch` call (which loads
 * Node's HTTP client) run on the next turn of the event loop, outside the caller. Counts of a send
 * worth another attempt (a network error, a timeout, a 5xx, a 408 or a 429) go back, for the next
 * one. The promise never rejects, a failure is reported, and the caller decides who waits for it.
 */
export function startSend(
  link: Link,
  groupsOf: () => Promise<PharnGroupInput[]> = () => Promise.resolve([]),
): Promise<void> {
  const { sender, schemaVersion, commit, onError } = link;
  const state = sharedState();
  const { requests } = state;
  state.requests = 0;
  return new Promise<void>((done) => setImmediate(done))
    .then(groupsOf)
    .then(async (groups) => {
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
      if (result.retry) state.requests += requests;
      report(result.reason, onError);
    })
    .catch((failure: unknown) => {
      // `send` never rejects; kept so a broken platform `fetch` is still reported.
      report(`sending to ${sender.origin} failed: ${String(failure)}`, onError);
    });
}

/**
 * Count one request this function instance serves, so pharn.dev has an error rate for the commit.
 * Call it once per request, first thing in a route handler, a Server Action or a page rendered per
 * request. Two calls in one request count it twice: a Server Action's, and that of the page it
 * renders again. Synchronous, starts no timer and never throws. The count is sent with the next
 * `reportNextError`, or on its own by a request counted a minute or more after the first unsent one
 * (through the platform's `waitUntil` when there is one): never one network request per request.
 *
 * It takes no options: the key, address, schema version and commit come from the environment, as
 * `reportNextError` reads them by default. An error's send takes the unsent counts to its own key, address and
 * commit, so options passed to `reportNextError` must match the environment. Without a key (or, on
 * a Vercel preview, without a preview key) and during `next build` nothing is counted.
 */
export function countRequest(): void {
  try {
    if (process.env['NEXT_PHASE'] === 'phase-production-build' || keyOf({}) === undefined) return;
    const state = sharedState();
    // Not `Date.now()`: Next.js aborts a Cache Components prerender that reads it.
    const now = performance.now();
    if (state.requests === 0) state.since = now;
    state.requests += 1;
    if (now - state.since < COUNT_FLUSH_MS) return;
    // Before anything can fail, so a bad key or a failed send also waits a minute.
    state.since = now;
    const link = openLink({});
    if (link !== undefined) handToWaitUntil(startSend(link));
  } catch (failure) {
    // A bad key, address or schema version: the message names the option, never its value.
    report(failure instanceof Error ? failure.message : 'counting a request failed', undefined);
  }
}
