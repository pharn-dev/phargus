// Reading a built file's source map and mapping one position through it: the symbolization worker
// (workers/symbolize.worker.ts) and the in-process error frame mapper (error-frames-in-process.ts)
// both use these. Node core only; erasable TypeScript only (Node type stripping loads this source
// for the worker under vitest).
//
// Every read is capped at `maxFileBytes`, and when the caller names `roots` every file read (built
// file and source map) must resolve, through realpath, inside one of them. Parse failures carry
// fixed reasons: V8's JSON.parse message quotes the start of the input, which must not leak. Only
// `sources` and `mappings` are used: a map's `sourcesContent` is parsed with the JSON but never read.
import { open, realpath } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getHeapStatistics } from 'node:v8';

/** Caps and confinement for one symbolization call. */
export type MapReadLimits = {
  /** Real paths of the directories reads are confined to; undefined means unconfined. */
  roots: string[] | undefined;
  /** Largest built file or source map read, in bytes. */
  maxFileBytes: number;
};

/** A built file's map: none, found but unusable (a fixed reason), or decoded. */
export type LoadedMap =
  | { kind: 'none' }
  | { kind: 'malformed'; reason: string }
  | { kind: 'map'; map: SourceMap; sourceRoot: string; baseUrl: string; mappingBytes: number };

/** A position in a source file: its URL (resolved against the map), 1-based line and column. */
export type SourcePosition = { url: string; line: number; column: number };

const COMMENT_PREFIXES = ['//# sourceMappingURL=', '//@ sourceMappingURL='];
const BASE64_MARKER = ';base64,';
const TOO_LARGE = Symbol('too large');

/** The built file a frame points at, or undefined when the frame is not a local file. */
export function builtFileOf(url: string): string | undefined {
  if (url.startsWith('file:')) {
    try {
      return fileURLToPath(url);
    } catch {
      // A file: URL with a remote host or bad encoding names no local file: frame left unchanged.
      return undefined;
    }
  }
  if (isAbsolute(url)) return url;
  return undefined;
}

function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The real paths of the roots (missing ones dropped), or undefined when reads are not confined. */
export async function realRoots(
  roots: readonly string[] | undefined,
): Promise<string[] | undefined> {
  if (roots === undefined) return undefined;
  const resolved: string[] = [];
  for (const root of roots) {
    try {
      resolved.push(await realpath(root));
    } catch {
      // A root that does not exist contains no readable file: dropping it confines reads further.
    }
  }
  return resolved;
}

/**
 * The path to read for `path`: itself when reads are not confined; its realpath when that lies
 * inside a root (so `..` and symlinks cannot escape); undefined otherwise.
 */
async function confine(path: string, roots: string[] | undefined): Promise<string | undefined> {
  if (roots === undefined) return path;
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    // Unresolvable means unreadable: "no map", as for any unreadable file.
    return undefined;
  }
  return roots.some((root) => isInside(real, root)) ? real : undefined;
}

/** Whether JSON.parse of `text` could use more than `budget` bytes of heap; allocates nothing. */
function exceedsParseBudget(text: string, budget: number): boolean {
  let estimate = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (code === 0x5c) index += 1;
      else if (code === 0x22) inString = false;
      estimate += 2;
    } else if (code === 0x22) {
      inString = true;
      estimate += 32;
    } else if (code === 0x7b) {
      estimate += 64;
    } else if (code === 0x5b) {
      estimate += 32;
    } else if (code === 0x2c || code === 0x3a) {
      estimate += 16;
    } else {
      estimate += 1;
    }
    if (estimate > budget) return true;
  }
  return false;
}

/**
 * The value of the last sourceMappingURL comment, found by scanning lines from the end. One line
 * is sliced at a time: splitting a file of millions of empty lines would exhaust the heap.
 */
function findMappingUrl(text: string): string | undefined {
  for (let end = text.length; end >= 0;) {
    const newline = end === 0 ? -1 : text.lastIndexOf('\n', end - 1);
    const line = text.slice(newline + 1, end).trim();
    for (const prefix of COMMENT_PREFIXES) {
      if (line.startsWith(prefix)) return line.slice(prefix.length).trim();
    }
    end = newline;
  }
  return undefined;
}

function freeHeap(): number {
  const { heap_size_limit: limit, used_heap_size: used } = getHeapStatistics();
  return Math.max(0, limit - used);
}

/**
 * JSON.parse is one native call: it is not interrupted when the heap nears its limit, and V8
 * aborts the whole process if it overruns the limit. So a map whose parse might not fit in half
 * the heap still free is refused before parsing.
 */
function fitsInHeap(text: string): boolean {
  return !exceedsParseBudget(text, freeHeap() / 2);
}

type MapPart = { sources: unknown[]; mappings: string };

/** Node's SourceMap loops to `sources.length`: a forged length (an object) would never end. */
function isMapPart(value: unknown): value is MapPart {
  const part = value as { sources?: unknown; mappings?: unknown } | null;
  return (
    typeof part === 'object' &&
    part !== null &&
    Array.isArray(part.sources) &&
    typeof part.mappings === 'string'
  );
}

/** The maps Node's SourceMap decodes (each section's, or the map itself); undefined if malformed. */
function mapParts(parsed: object): MapPart[] | undefined {
  const { sections } = parsed as { sections?: unknown };
  let parts: unknown[] = [parsed];
  if (sections) {
    if (!Array.isArray(sections)) return undefined;
    parts = sections.map((section: unknown) => (section as { map?: unknown } | null)?.map);
  }
  return parts.every(isMapPart) ? parts : undefined;
}

/** Reasons are fixed strings: no part of `text` (which may be any file a frame named) leaks. */
function buildMap(text: string, baseUrl: string): LoadedMap {
  if (!fitsInHeap(text)) {
    return { kind: 'malformed', reason: 'source map is too large to parse within the heap' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'malformed', reason: 'source map is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'malformed', reason: 'source map is not a JSON object' };
  }
  const parts = mapParts(parsed);
  if (parts === undefined) {
    return { kind: 'malformed', reason: 'source map has no sources array or mappings string' };
  }
  // Decoding costs about 20 bytes of heap per mapping byte, and an overrun aborts the process.
  const mappingBytes = parts.reduce((sum, part) => sum + part.mappings.length, 0);
  if (mappingBytes > freeHeap() / 32) {
    return { kind: 'malformed', reason: 'source map mappings are too large to decode in the heap' };
  }
  const root = (parsed as { sourceRoot?: unknown }).sourceRoot;
  let sourceRoot = typeof root === 'string' ? root : '';
  if (sourceRoot !== '' && !sourceRoot.endsWith('/')) sourceRoot += '/';
  // Node's SourceMap keeps what it is given: dropping `sourcesContent` first keeps it off the heap
  // for as long as a caller holds the map.
  for (const part of parts) delete (part as { sourcesContent?: unknown }).sourcesContent;
  try {
    const map = new SourceMap(parsed as ConstructorParameters<typeof SourceMap>[0]);
    return { kind: 'map', map, sourceRoot, baseUrl, mappingBytes };
  } catch {
    return { kind: 'malformed', reason: 'source map could not be decoded' };
  }
}

/** The file's text; TOO_LARGE past `maxBytes`; undefined when it cannot be read as a file. */
async function readCapped(
  path: string,
  maxBytes: number,
): Promise<string | undefined | typeof TOO_LARGE> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    // An unreadable file means "no map" for symbolization, not a failure.
    return undefined;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return undefined;
    if (stats.size > maxBytes) return TOO_LARGE;
    // One byte of room past the stat() size detects a file that grew while being read.
    const buffer = Buffer.allocUnsafe(stats.size + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length === buffer.length) return length > maxBytes ? TOO_LARGE : undefined;
    }
    return buffer.toString('utf8', 0, length);
  } catch {
    // As above: a read error mid-file means "no map", never a failed task.
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * The source map the built `file` names in its last `sourceMappingURL` comment: an inline base64
 * map, or a local file resolved against the built file. `roots` are real paths (`realRoots`).
 */
export async function loadSourceMap(file: string, limits: MapReadLimits): Promise<LoadedMap> {
  const readable = await confine(file, limits.roots);
  if (readable === undefined) return { kind: 'none' };
  const builtText = await readCapped(readable, limits.maxFileBytes);
  // A built file over the cap is left unsymbolized rather than read.
  if (builtText === undefined || builtText === TOO_LARGE) return { kind: 'none' };
  const value = findMappingUrl(builtText);
  if (value === undefined || value === '') return { kind: 'none' };
  const builtUrl = pathToFileURL(file).href;

  if (value.startsWith('data:')) {
    const marker = value.indexOf(BASE64_MARKER);
    if (marker < 0) return { kind: 'malformed', reason: 'inline source map is not base64' };
    const encoded = value.slice(marker + BASE64_MARKER.length);
    return buildMap(Buffer.from(encoded, 'base64').toString('utf8'), builtUrl);
  }

  let mapPath: string;
  let mapUrl: URL;
  try {
    mapUrl = new URL(value, builtUrl);
    if (mapUrl.protocol !== 'file:') return { kind: 'none' };
    mapPath = fileURLToPath(mapUrl);
  } catch {
    return { kind: 'none' };
  }
  const mapReadable = await confine(mapPath, limits.roots);
  if (mapReadable === undefined) return { kind: 'none' };
  const mapText = await readCapped(mapReadable, limits.maxFileBytes);
  if (mapText === undefined) return { kind: 'none' };
  if (mapText === TOO_LARGE) {
    const limit = String(limits.maxFileBytes);
    return { kind: 'malformed', reason: `source map is over the ${limit}-byte maxFileBytes limit` };
  }
  return buildMap(mapText, mapUrl.href);
}

/**
 * The source position of a built 1-based `line` and `column`, or undefined when the map has no
 * entry on that line (a guess from a neighbouring line is never returned).
 */
export function originalPositionFor(
  loaded: LoadedMap & { kind: 'map' },
  line: number,
  column: number,
): SourcePosition | undefined {
  const entry = loaded.map.findEntry(line - 1, column - 1);
  if (
    !('originalSource' in entry) ||
    typeof entry.originalSource !== 'string' ||
    entry.generatedLine !== line - 1
  ) {
    return undefined;
  }
  let url: string;
  try {
    url = new URL(loaded.sourceRoot + entry.originalSource, loaded.baseUrl).href;
  } catch {
    return undefined;
  }
  return {
    url,
    line: entry.originalLine + 1,
    column: entry.originalColumn + (column - 1 - entry.generatedColumn) + 1,
  };
}
