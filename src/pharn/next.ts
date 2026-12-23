import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCommit } from '../agent/commit.js';
import { buildErrorRecord, type ErrorFrame } from '../agent/error-record.js';
import { mapErrorFramesInProcess } from '../analyzer/error-frames-in-process.js';
import { buildPharnPayload, type PharnPayload } from './payload.js';
import { createPharnSender } from './sender.js';

// The in-process reporter of the pharn.dev link (CORE-548), for a Next.js app on a serverless
// function: there is no pipe into `phargus serve` and no timer is guaranteed after the response, so
// `onRequestError` builds the payload for its one error and starts one request. The hook never
// waits on it: the promise goes to the platform's `waitUntil` when there is one, else it runs on
// its own with a short timeout. Importing this file starts nothing: no sampler, no request tracing.

/** The key, as `phargus serve` reads it. */
export const PHARN_KEY_VARIABLE = 'PHARGUS_PHARN_KEY';
/** The key used on a Vercel deployment whose `VERCEL_ENV` is not `production`. */
export const PHARN_PREVIEW_KEY_VARIABLE = 'PHARGUS_PHARN_PREVIEW_KEY';
/** The intake address, for a test intake, as `phargus serve` reads it. */
export const PHARN_URL_VARIABLE = 'PHARGUS_PHARN_URL';

/** Sends that may be in flight at once in this process; an error past it is not sent. */
export const MAX_IN_FLIGHT = 10;

const DEFAULT_TIMEOUT_MS = 5000;

/** Where `@vercel/functions` finds the request's `waitUntil`; set by the platform, absent elsewhere. */
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');

type RequestContextGlobal = {
  [REQUEST_CONTEXT]?: { get?: () => { waitUntil?: (promise: Promise<unknown>) => void } };
};

export type NextErrorReporterOptions = {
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
  /**
   * The app's root: a frame whose file lies inside it, outside `node_modules`, is in-app and sent
   * with its path relative to it. Default: `process.cwd()`.
   */
  root?: string;
  /** The environment the key, address, commit and `VERCEL_ENV` are read from (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Called with the first failure after a success (or after the start), and not again until a send
   * succeeds. The message names the intake's origin, never the key. Default: a process warning.
   */
  onError?: (error: Error) => void;
};

let inFlight = 0;
/** True after a reported failure, until a send succeeds: a failure streak is reported once. */
let failing = false;

function report(message: string, onError: ((error: Error) => void) | undefined): void {
  if (failing) return;
  failing = true;
  const error = new Error(`pharn.dev link: ${message}`);
  try {
    if (onError !== undefined) {
      onError(error);
      return;
    }
  } catch {
    // The callback threw; fall through so the failure is never silent.
  }
  try {
    process.emitWarning(error);
  } catch {
    // Reporting must never throw into the hook.
  }
}

/** `file` as a local path: a `file:` URL converted, an absolute path as is, anything else undefined. */
function localPathOf(file: string): string | undefined {
  if (file.startsWith('file:')) {
    try {
      return fileURLToPath(file);
    } catch {
      // A file: URL naming a remote host names no local file.
      return undefined;
    }
  }
  return isAbsolute(file) ? file : undefined;
}

/** The path of an in-app file relative to `root`, `/`-separated, or undefined. */
function appPathOf(file: string, root: string): string | undefined {
  const local = localPathOf(file);
  if (local === undefined) return undefined;
  // `relative` resolves both against the working directory itself. No `resolve`, `join` or `fs`
  // call here: a bundler's file tracer reads those as dynamic file access and would copy the whole
  // project into the function.
  const rel = relative(root, local);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  const path = rel.split(sep).join('/');
  return path.split('/').includes('node_modules') ? undefined : path;
}

/**
 * A frame at its built position, flagged `unmapped`: the receiver must not match its line against
 * the source (no guessed line, ever). Used only when mapping the frames failed altogether.
 */
function builtFrame(frame: ErrorFrame, root: string): ErrorFrame {
  const path = appPathOf(frame.file, root);
  return {
    ...frame,
    inApp: path !== undefined,
    ...(path === undefined ? {} : { path }),
    unmapped: true,
  };
}

/**
 * The frames mapped through the `.map` next to each built chunk (CORE-550; Next.js ships them with
 * `addNextServerSourceMapsToTraces`): a mapped frame names its source path and line, any other keeps
 * its built position flagged `unmapped`. If mapping fails altogether (a file system error), every
 * frame is sent at its built position and the failure is reported.
 */
async function mappedFrames(
  frames: readonly ErrorFrame[],
  root: string,
  onError: ((error: Error) => void) | undefined,
): Promise<ErrorFrame[]> {
  try {
    return await mapErrorFramesInProcess(frames, { repoRoot: root });
  } catch (failure) {
    report(`mapping the frames failed, sent unmapped: ${String(failure)}`, onError);
    return frames.map((frame) => builtFrame(frame, root));
  }
}

/** Hands `promise` to the request's `waitUntil`, when the platform offers one. */
function handToWaitUntil(promise: Promise<void>): void {
  try {
    const context = (globalThis as RequestContextGlobal)[REQUEST_CONTEXT]?.get?.();
    if (typeof context?.waitUntil === 'function') context.waitUntil(promise);
  } catch {
    // A broken platform global: the send still runs on its own.
  }
}

function start(error: unknown, options: NextErrorReporterOptions): void {
  const env = options.env ?? process.env;
  const { onError } = options;
  const vercelEnv = env['VERCEL_ENV'];
  const preview = vercelEnv !== undefined && vercelEnv !== '' && vercelEnv !== 'production';
  const key = preview
    ? (options.previewKey ?? env[PHARN_PREVIEW_KEY_VARIABLE])
    : (options.key ?? env[PHARN_KEY_VARIABLE]);
  // No key: no sender, no request, no fetch.
  if (key === undefined || key === '') return;
  if (inFlight >= MAX_IN_FLIGHT) {
    report(`${String(MAX_IN_FLIGHT)} sends in flight; an error was not sent`, onError);
    return;
  }
  const url = options.url ?? env[PHARN_URL_VARIABLE];
  const sender = createPharnSender({
    key,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(url === undefined || url === '' ? {} : { url }),
  });
  const record = buildErrorRecord(error, {
    origin: 'handled',
    pid: process.pid,
    timestamp: Date.now(),
  });
  const root = options.root ?? process.cwd();
  const { commit } = readCommit(env);
  const payloadOf = (frames: ErrorFrame[]): PharnPayload | undefined =>
    buildPharnPayload([
      {
        error: {
          class: record.class,
          origin: record.origin,
          frames,
          ...(record.code === undefined ? {} : { code: record.code }),
          ...(commit === undefined ? {} : { commit }),
        },
        count: 1,
        firstSeen: record.timestamp,
        lastSeen: record.timestamp,
      },
    ]);
  // Built here, in the hook, so an error the payload cannot carry is reported at once; also the
  // payload sent if the mapped frames cannot be sent.
  const unmapped = payloadOf(record.frames.map((frame) => builtFrame(frame, root)));
  if (unmapped === undefined) {
    // The class is not quoted: it may be what looked like a secret.
    report('an error whose class name cannot be sent was not sent', onError);
    return;
  }
  inFlight += 1;
  // The work starts on the next turn of the event loop, so neither mapping the frames nor the first
  // `fetch` call (which loads Node's HTTP client) runs inside the hook.
  const sending = new Promise<void>((done) => setImmediate(done))
    .then(() => mappedFrames(record.frames, root, onError))
    .then(async (frames) => {
      const result = await sender.send(payloadOf(frames) ?? unmapped);
      if (result.ok) failing = false;
      else report(result.reason, onError);
    })
    .catch((failure: unknown) => {
      // `send` never rejects; kept so a broken platform `fetch` is still reported.
      report(`sending to ${sender.origin} failed: ${String(failure)}`, onError);
    })
    .finally(() => {
      inFlight -= 1;
    });
  handToWaitUntil(sending);
}

/**
 * Report one error from Next.js's `onRequestError(error, request, context)` to pharn.dev: builds the
 * allow-listed payload for this error (`docs/schema/production-errors.v1.json`, origin `handled`,
 * the commit from `PHARGUS_COMMIT` or a platform variable such as `VERCEL_GIT_COMMIT_SHA`) and starts
 * one request. Returns at once and never throws: do not await anything for it. The request is
 * handed to the platform's `waitUntil` (`@vercel/request-context`) when there is one, so the
 * function is not frozen mid-send; elsewhere it runs on its own, bounded by `timeoutMs`.
 *
 * `request` and `context` are taken so the hook's arguments can be passed through; nothing of
 * them is sent (no path, header or route). Nothing is sent without a key, nor, without a preview
 * key, where `VERCEL_ENV` is set and is not `production`.
 */
export function reportNextError(
  error: unknown,
  request?: unknown,
  context?: unknown,
  options: NextErrorReporterOptions = {},
): void {
  try {
    start(error, options);
  } catch (failure) {
    // A bad key or address: the sender's message names the option, never its value.
    report(failure instanceof Error ? failure.message : 'the report failed', options.onError);
  }
}
