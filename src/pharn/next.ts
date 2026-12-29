import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureError, capturesErrors } from '../agent/capture-error.js';
import { buildErrorRecord, type ErrorFrame } from '../agent/error-record.js';
import { recordRoute } from '../agent/record-route.js';
import { mapErrorFramesInProcess } from '../analyzer/error-frames-in-process.js';
import {
  holdError,
  MAX_IN_FLIGHT,
  openLink,
  PHARN_KEY_VARIABLE,
  PHARN_PREVIEW_KEY_VARIABLE,
  PHARN_URL_VARIABLE,
  report,
  type InProcessOptions,
} from './in-process.js';
import { observatoryRuns } from '../shared/observatory-mark.js';
import { REPO_SUBDIR_VARIABLE, repoSubdirPrefixer } from '../shared/repo-subdir.js';
import { toPayloadGroup, type PharnError } from './payload.js';

// The in-process reporter of the pharn.dev link (CORE-548), for a Next.js app on a serverless
// function: there is no pipe into `pharn-node-diagnostics serve` and no timer is guaranteed after the response, so
// `onRequestError` hands its error to `in-process.ts`, which starts a request at once and counts the
// repeats within a second into one more. The hook never waits on it: the promise goes to the
// platform's `waitUntil` when there is one, else it runs on its own with a short timeout. Importing
// this file starts nothing: no sampler, no request tracing.
//
// In a process that runs the agent (a Next.js server), `reportNextError` also hands it the error and
// the route template (CORE-1151). While the observatory's agent takes errors it does only that: the
// observatory's thread sends them.

export { MAX_IN_FLIGHT, PHARN_KEY_VARIABLE, PHARN_PREVIEW_KEY_VARIABLE, PHARN_URL_VARIABLE };

export type ErrorReporterOptions = InProcessOptions & {
  /**
   * The app's root: a frame whose file lies inside it, outside `node_modules`, is in-app and sent
   * with its path relative to it. Default: `process.cwd()`.
   */
  root?: string;
};

export type NextErrorReporterOptions = ErrorReporterOptions;

/** True after the warning about a bad `PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR`: it is a setting, so one is enough. */
let subdirWarned = false;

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

/** Puts the app's folder in the repository (`PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR`) before each in-app path. */
function repoPaths(options: ErrorReporterOptions): (frames: readonly ErrorFrame[]) => ErrorFrame[] {
  const subdir = (options.env ?? process.env)[REPO_SUBDIR_VARIABLE];
  return repoSubdirPrefixer(subdir, (message) => {
    // Not through `report`: every send that succeeds would make it warn again.
    if (subdirWarned) return;
    subdirWarned = true;
    process.emitWarning(message);
  });
}

/**
 * The error `identity` names, as it is sent: frames mapped, in-app paths from the repository's root.
 * It reads the identity alone, so an error waiting to be sent keeps no message or stack alive.
 */
async function errorFrom(
  identity: string,
  options: ErrorReporterOptions,
  commit: string | undefined,
): Promise<PharnError> {
  const [name, code, frames] = JSON.parse(identity) as [string, string | null, ErrorFrame[]];
  const mapped = await mappedFrames(frames, options.root ?? process.cwd(), options.onError);
  return {
    class: name,
    origin: 'handled',
    frames: repoPaths(options)(mapped),
    ...(code === null ? {} : { code }),
    ...(commit === undefined ? {} : { commit }),
  };
}

function start(error: unknown, options: ErrorReporterOptions): void {
  const link = openLink(options);
  // No key: no sender, no request, no fetch.
  if (link === undefined) return;
  const record = buildErrorRecord(error, {
    origin: 'handled',
    pid: process.pid,
    timestamp: Date.now(),
  });
  const { timestamp } = record;
  // Checked here, in the hook, so an error the payload cannot carry is reported at once and takes
  // no request counts with it. Mapping changes only the frames, which never make a group unsendable.
  if (
    toPayloadGroup({ error: record, count: 1, firstSeen: timestamp, lastSeen: timestamp }) ===
    undefined
  ) {
    // The class is not quoted: it may be what looked like a secret.
    report('an error whose class name cannot be sent was not sent', link.onError);
    return;
  }
  const identity = JSON.stringify([record.class, record.code ?? null, record.frames]);
  const { commit } = link;
  holdError(link, identity, timestamp, () => errorFrom(identity, options, commit));
}

/** Takes one error to send, as every in-process reporter does. A failure is reported, never thrown. */
export function takeError(error: unknown, options: ErrorReporterOptions): void {
  try {
    start(error, options);
  } catch (failure) {
    // A bad key, address or schema version: the message names the option, never its value.
    report(failure instanceof Error ? failure.message : 'the report failed', options.onError);
  }
}

/**
 * The route template in `context.routePath`, which names files of the app, never the path requested.
 * It is usually the route (`/blog/[slug]`), but for an App Router revalidation or a failed prerender
 * it can be the file's entry, `/(shop)/blog/[slug]/page`: the route groups, the parallel slots and the
 * last `/page` or `/route` are taken off. A folder of the app named `page` or `route` at the end of an
 * App Router route goes with them. An intercepting segment (`(.)photo`) stays.
 */
function routeTemplateOf(context: unknown): string | undefined {
  const { routePath, routerKind } = (context ?? {}) as {
    routePath?: unknown;
    routerKind?: unknown;
  };
  if (typeof routePath !== 'string' || !routePath.startsWith('/')) return undefined;
  if (routerKind !== 'App Router') return routePath;
  return (
    routePath.replace(/\/(?:\([^/]*\)|@[^/]*)(?=\/|$)/g, '').replace(/\/(?:page|route)$/, '') || '/'
  );
}

/**
 * Report one error from Next.js's `onRequestError(error, request, context)` to pharn.dev: builds the
 * allow-listed payload for this error (`docs/schema/`, version 1 or 2 as set, origin `handled`,
 * the commit from `PHARN_NODE_DIAGNOSTICS_COMMIT`, the revision in `OTEL_RESOURCE_ATTRIBUTES` or a platform
 * variable such as `VERCEL_GIT_COMMIT_SHA`) and starts one request. Returns at once and never
 * throws: do not await anything for it. The request is
 * handed to the platform's `waitUntil` (`@vercel/request-context`) when there is one, so the
 * function is not frozen mid-send; elsewhere it runs on its own, bounded by `timeoutMs`. The requests
 * counted by `countRequest` since the last send go with it, as the payload's `traffic`.
 *
 * Repeats of the error within a second go in one more request, as one group with their count. At most
 * MAX_IN_FLIGHT requests are in flight. After a network error, a timeout, a 5xx, a 408 or a 429 the
 * errors of that request are held again and sending pauses for 5 s, or for a 429's `retry-after`
 * (1 s to 60 s). Errors reported meanwhile, up to 50 different ones, are counted and leave with a
 * later request: the next error's, or the next one `countRequest` counts.
 *
 * `request` and `context` are taken so the hook's arguments can be passed through; nothing of
 * them is sent (no path, header or route). Nothing is sent without a key, nor, without a preview
 * key, where `VERCEL_ENV` is set and is not `production`.
 *
 * With the agent in the process the error is also recorded as `captureError` does, key or not, and
 * `context.routePath` is the route template on that line and on the request's span. While the agent of
 * `pharn-node-diagnostics/observatory` takes errors that is all: its worker thread sends the error, and
 * `options` are not used. Before that agent has read its config, and once it is off (after `close()`,
 * a failed worker thread, or a config file that says so), the error is sent from here.
 */
export function reportNextError(
  error: unknown,
  request?: unknown,
  context?: unknown,
  options: NextErrorReporterOptions = {},
): void {
  let route: string | undefined;
  try {
    route = routeTemplateOf(context);
  } catch {
    // A context that cannot be read names no route.
  }
  // Read now, so the agent keeps the template and nothing else of `context`. Without one, a route
  // another integration recorded for the request (Express under a custom server) stays.
  if (route !== undefined) {
    const template = route;
    recordRoute(undefined, () => template);
  }
  captureError(error);
  // The observatory's thread sends what its agent takes. When that agent takes nothing, this does.
  if (!(observatoryRuns() && capturesErrors())) takeError(error, options);
}
