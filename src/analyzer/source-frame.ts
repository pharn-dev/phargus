// What a frame becomes once a symbolizer has (or has not) found its source position: shared by the
// worker-based error frame symbolizer (error-frames.ts) and the in-process mapper
// (error-frames-in-process.ts). No `path.resolve` or `join` here: `relative` resolves its arguments
// itself, and a bundler's file tracer (Turbopack, when the in-process mapper is bundled into a
// Next.js function) reads a dynamic `resolve` as file access and would trace the whole project.
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ErrorFrame } from '../agent/error-record.js';
import type { SourcePosition } from './source-map-file.js';

/** `file` as a local path: a `file:` URL converted, an absolute path as is, anything else undefined. */
function localPathOf(file: string): string | undefined {
  if (file.startsWith('file:')) {
    try {
      return fileURLToPath(file);
    } catch {
      // A file: URL naming a remote host or badly encoded names no local file.
      return undefined;
    }
  }
  return isAbsolute(file) ? file : undefined;
}

/** `path` relative to `root`, `/`-separated, or undefined when it is `root` itself or outside it. */
function relativeInside(path: string, root: string): string | undefined {
  const rel = relative(root, path);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined;
  }
  return rel.split(sep).join('/');
}

/** The repository path of an in-app file: inside `root` and under no `node_modules` directory. */
function appPathOf(relativePath: string | undefined): string | undefined {
  if (relativePath === undefined || relativePath.split('/').includes('node_modules')) {
    return undefined;
  }
  return relativePath;
}

/**
 * One frame's result:
 * - mapped to a source inside the root: the source position (`file` the absolute source path),
 *   `inApp` and `path` from it;
 * - mapped to a source outside the root: the mapping is refused, as for a frame no map covers;
 * - not mapped (no map, a malformed or oversized map, a file outside the root): the built position
 *   kept as written and `unmapped: true`, `inApp` and `path` from the built file.
 * `path` is set only on an in-app frame, so a full path is never in it.
 */
export function toSourceFrame(
  frame: ErrorFrame,
  result: { original?: SourcePosition | undefined },
  root: string,
): ErrorFrame {
  const fn = frame.function === undefined ? {} : { function: frame.function };
  const original = result.original;
  const sourcePath = original === undefined ? undefined : localPathOf(original.url);
  const sourceRelative = sourcePath === undefined ? undefined : relativeInside(sourcePath, root);
  if (original !== undefined && sourcePath !== undefined && sourceRelative !== undefined) {
    const path = appPathOf(sourceRelative);
    return {
      file: sourcePath,
      line: original.line,
      column: original.column,
      ...fn,
      inApp: path !== undefined,
      ...(path === undefined ? {} : { path }),
    };
  }
  const builtPath = localPathOf(frame.file);
  const path = appPathOf(builtPath === undefined ? undefined : relativeInside(builtPath, root));
  return {
    file: frame.file,
    line: frame.line,
    column: frame.column,
    ...fn,
    inApp: path !== undefined,
    ...(path === undefined ? {} : { path }),
    unmapped: true,
  };
}

/**
 * `root` with symlinks resolved, as the stack frames name files (Node reports a module's real path);
 * `root` itself when it cannot be resolved (it then confines every read to nothing).
 */
export function realRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    // A missing root: no file is read and every frame is left at its built position.
    return root;
  }
}
