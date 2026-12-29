import type { ErrorFrame } from '../agent/error-record.js';

// An app below the repository root (a monorepo, CORE-1148): its error frames are named relative to
// the app, and a receiver looks them up from the root. String work only, no `fs`, `resolve` or
// `join`: a bundler's file tracer reads those as file access (see src/pharn/next.ts).

/** The app's folder in the repository, as `pharn-node-diagnostics serve` and `reportNextError` read it. */
export const REPO_SUBDIR_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_REPO_SUBDIR';

const MAX_LENGTH = 200;
/** The longest frame path the collector and the pharn.dev payload accept. */
const MAX_PATH_LENGTH = 512;
/**
 * A folder name the pharn.dev payload accepts (`SCHEMA_PATTERNS.path`); with any other, no frame
 * would keep its path.
 */
const FOLDER = /^@?[A-Za-z0-9_.+()[\]~-]+$/;

/** `apps/web/`, '' when no folder is named (unset, empty, `.`), or undefined when refused. */
function prefixOf(value = ''): string | undefined {
  if (value.length > MAX_LENGTH || value.startsWith('/')) return undefined;
  const folders = value.split('/').filter((name) => name !== '' && name !== '.');
  return folders.every((name) => name !== '..' && FOLDER.test(name))
    ? folders.map((name) => `${name}/`).join('')
    : undefined;
}

/**
 * A function that puts the folder `value` names before the `path` of every frame that has one. It
 * always adds the folder, also to a path that already starts with it: an app in `app` really has
 * `app/app/page.tsx`. A frame whose path the folder makes longer than MAX_PATH_LENGTH becomes
 * `inApp: false` without a path, because the collector would refuse every frame of the error for it.
 * A value that cannot be used is reported once, here, through `warn`, and the paths stay as they are.
 */
export function repoSubdirPrefixer(
  value: string | undefined,
  warn: (message: string) => void,
): (frames: readonly ErrorFrame[]) => ErrorFrame[] {
  const prefix = prefixOf(value);
  if (prefix === undefined) {
    warn(
      `${REPO_SUBDIR_VARIABLE} (or --repo-subdir) must be a folder inside the repository, such as ` +
        `apps/web: no leading "/", no "..", at most ${String(MAX_LENGTH)} characters, and only ` +
        `letters, digits and _ . + ( ) [ ] ~ - (a name may start with @); got ` +
        `${JSON.stringify(value?.slice(0, MAX_LENGTH))}. Frame paths are sent without the folder`,
    );
  }
  return (frames) =>
    frames.map((frame) => {
      const { path, ...rest } = frame;
      if (!prefix || path === undefined) return frame;
      const repoPath = `${prefix}${path}`;
      return repoPath.length > MAX_PATH_LENGTH
        ? { ...rest, inApp: false }
        : { ...rest, path: repoPath };
    });
}
