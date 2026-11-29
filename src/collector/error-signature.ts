import { createHash } from 'node:crypto';
import type { ErrorFrame } from '../agent/error-record.js';

// An error's signature (CORE-526): an identity for "the same bug" that survives a deploy. It is built
// from the class name and the top in-app frames, each taken as its source file and function name, so
// an edit above a frame (which moves its line) keeps the signature. The algorithm is specified in
// docs/API.md ("Error signature") so a receiver can recompute it; change it only behind a new version.

/** The version prefix of every signature this collector computes. */
export const ERROR_SIGNATURE_VERSION = 'v1';

/** How many frames a signature is built from: the innermost ones that qualify. */
export const SIGNATURE_FRAME_COUNT = 3;

/** What a v1 signature looks like: the version, a colon and 64 lowercase hex digits. */
export const ERROR_SIGNATURE_PATTERN = /^v1:[0-9a-f]{64}$/;

/**
 * A known weakness of one signature:
 * - `anonymous` — a frame it was built from has no function name, so different functions of one
 *   file share it;
 * - `unmapped` — a frame it was built from kept its built position (no source map): its file and
 *   function name are the bundle's, which change with the build;
 * - `no-in-app-frames` — no frame was in-app (the collector ran without a repository root, or the
 *   error came from dependencies only): it falls back to file basenames, or the class alone.
 */
export type ErrorSignatureFlag = 'anonymous' | 'unmapped' | 'no-in-app-frames';

/** An error's signature, its weaknesses and whether it has any. */
export type ErrorSignature = {
  signature: string;
  /** In this order, each at most once: `anonymous`, `unmapped`, `no-in-app-frames`. */
  flags: ErrorSignatureFlag[];
  /** True when `flags` is not empty: the signature may merge two bugs or split one across builds. */
  unstable: boolean;
};

/** What a signature reads from an error: its class and frames, innermost first. */
export type SignableError = { readonly class: string; readonly frames: readonly ErrorFrame[] };

/** Fields separator of the hashed input; a file path cannot hold it. */
const SEPARATOR = '\u0000';

function isInApp(frame: ErrorFrame): frame is ErrorFrame & { path: string } {
  return frame.inApp === true && typeof frame.path === 'string';
}

/** A frame the fallback may use: not marked outside the app, not Node's own, not a dependency. */
function isFallbackFrame(frame: ErrorFrame): boolean {
  return (
    frame.inApp !== false &&
    !frame.file.startsWith('node:') &&
    !/[\\/]node_modules[\\/]/.test(frame.file)
  );
}

/** The last segment of a `/`- or `\`-separated file name or URL. */
function basename(file: string): string {
  return file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1);
}

/**
 * The v1 signature of `error`. Frames are taken innermost first: the first SIGNATURE_FRAME_COUNT
 * in-app frames (`inApp: true`, with a `path`), each as its `path` and function name (`''` when
 * unnamed). When no frame is in-app, the first SIGNATURE_FRAME_COUNT frames that are not `inApp:
 * false`, not `node:` and not under `node_modules`, each as its file's basename and function name.
 * The hashed input is the class followed by each frame's file and name, joined by U+0000, encoded as
 * UTF-8; the signature is `v1:` and the input's SHA-256 in lowercase hex. Lines, columns, the message
 * and the code are not read.
 */
export function errorSignature(error: SignableError): ErrorSignature {
  const inApp = error.frames.filter(isInApp).slice(0, SIGNATURE_FRAME_COUNT);
  const fallback = inApp.length === 0;
  const chosen = fallback
    ? error.frames.filter(isFallbackFrame).slice(0, SIGNATURE_FRAME_COUNT)
    : inApp;
  const fields: string[] = [error.class];
  let anonymous = false;
  let unmapped = false;
  for (const frame of chosen) {
    const name = frame.function ?? '';
    fields.push(fallback ? basename(frame.file) : (frame.path as string), name);
    if (name === '') anonymous = true;
    if (frame.unmapped === true) unmapped = true;
  }
  const flags: ErrorSignatureFlag[] = [];
  if (anonymous) flags.push('anonymous');
  if (unmapped) flags.push('unmapped');
  if (fallback) flags.push('no-in-app-frames');
  const digest = createHash('sha256').update(fields.join(SEPARATOR), 'utf8').digest('hex');
  return {
    signature: `${ERROR_SIGNATURE_VERSION}:${digest}`,
    flags,
    unstable: flags.length > 0,
  };
}

/** The errors of one signature among those `groupErrors` was given. */
export type ErrorGroup = {
  signature: string;
  class: string;
  count: number;
  /** Earliest and latest `timestamp` among the group's errors, epoch ms. */
  firstSeen: number;
  lastSeen: number;
  signatureFlags: ErrorSignatureFlag[];
  unstable: boolean;
};

/**
 * `errors` grouped by signature: one group per signature, in the order each first appears, with how
 * many errors it holds and their earliest and latest timestamps.
 */
export function groupErrors(
  errors: readonly (SignableError & { readonly timestamp: number })[],
): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup>();
  for (const error of errors) {
    const { signature, flags, unstable } = errorSignature(error);
    const group = groups.get(signature);
    if (group === undefined) {
      groups.set(signature, {
        signature,
        class: error.class,
        count: 1,
        firstSeen: error.timestamp,
        lastSeen: error.timestamp,
        signatureFlags: flags,
        unstable,
      });
      continue;
    }
    group.count += 1;
    group.firstSeen = Math.min(group.firstSeen, error.timestamp);
    group.lastSeen = Math.max(group.lastSeen, error.timestamp);
  }
  return [...groups.values()];
}
