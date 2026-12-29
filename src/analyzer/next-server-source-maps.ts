import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** What `addNextServerSourceMapsToTraces` did: trace files read, and maps added to them. */
export type NextServerSourceMapsResult = { traces: number; maps: number };

type Trace = { files: string[] } & Record<string, unknown>;

const TRACE_SUFFIX = '.nft.json';

/** Every `*.nft.json` under `dir`, depth first; a missing `dir` rejects. */
async function traceFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await traceFiles(path)));
    else if (entry.isFile() && entry.name.endsWith(TRACE_SUFFIX)) found.push(path);
  }
  return found;
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    // A chunk with no map next to it has nothing to add.
    return false;
  }
}

async function readTrace(path: string): Promise<Trace> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`${path} is not a JSON trace file`, { cause: error });
  }
  const files = (parsed as { files?: unknown } | null)?.files;
  if (!Array.isArray(files) || !files.every((file) => typeof file === 'string')) {
    throw new Error(`${path} has no "files" list of strings`);
  }
  return parsed as Trace;
}

/** Rewrites the source map at `path` without `sourcesContent`, in the map and in every section. */
async function stripSourcesContent(path: string): Promise<void> {
  let map: unknown;
  try {
    map = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`${path} is not a JSON source map`, { cause: error });
  }
  if (typeof map !== 'object' || map === null) throw new Error(`${path} is not a source map`);
  const parts: unknown[] = [map];
  const { sections } = map as { sections?: unknown };
  if (Array.isArray(sections)) {
    parts.push(...sections.map((section: unknown) => (section as { map?: unknown } | null)?.map));
  }
  for (const part of parts) {
    if (typeof part === 'object' && part !== null)
      delete (part as Record<string, unknown>).sourcesContent;
  }
  await writeFile(path, JSON.stringify(map));
}

/**
 * The Next.js build step that ships the maps error frames are mapped with (CORE-550), as
 * `pharn-node-diagnostics serve --repo-root` does. Next writes a `.map` next to every server chunk, but the
 * file traces (`*.nft.json`) that `output: 'standalone'` is packaged from list the chunks without their
 * maps, and a Turbopack build ignores
 * `outputFileTracingIncludes` globs under `.next`. This adds, to every trace under
 * `<distDir>/server`, the map of the trace's entry file and of each traced `.js` file under
 * `<distDir>/server` that has one, and rewrites each such map without `sourcesContent`, so the
 * deployed app carries mappings, not source. Run it from `next.config`:
 * `compiler: { runAfterProductionCompile: ({ distDir }) => addNextServerSourceMapsToTraces(distDir) }`.
 *
 * Idempotent. Rejects, failing the build, when `<distDir>/server` cannot be read or a trace or map
 * is not JSON. Node core only.
 */
export async function addNextServerSourceMapsToTraces(
  distDir: string,
): Promise<NextServerSourceMapsResult> {
  const serverDir = resolve(distDir, 'server');
  const traces = await traceFiles(serverDir);
  const stripped = new Set<string>();
  let added = 0;
  for (const tracePath of traces) {
    const trace = await readTrace(tracePath);
    const traceDir = dirname(tracePath);
    const listed = new Set(trace.files);
    const entry = tracePath.slice(0, -TRACE_SUFFIX.length);
    const built = [entry, ...trace.files.map((file) => resolve(traceDir, file))];
    let changed = false;
    for (const file of built) {
      if (!file.endsWith('.js') || !isInside(file, serverDir)) continue;
      const mapPath = `${file}.map`;
      if (!(await isFile(mapPath))) continue;
      if (!stripped.has(mapPath)) {
        await stripSourcesContent(mapPath);
        stripped.add(mapPath);
      }
      const name = relative(traceDir, mapPath).split(sep).join('/');
      if (listed.has(name)) continue;
      trace.files.push(name);
      listed.add(name);
      added += 1;
      changed = true;
    }
    if (changed) await writeFile(tracePath, JSON.stringify(trace));
  }
  return { traces: traces.length, maps: added };
}
