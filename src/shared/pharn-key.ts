// Whether this process has, or had, a pharn.dev ingest key. `src/pharn` marks a key passed in code,
// and the OTLP exporters ask, since pharn.dev takes metadata only (decision 0003). It is here because
// `src/otel` does not import `src/pharn`.

/** The key, as `pharn-node-diagnostics serve` reads it. */
export const PHARN_KEY_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_PHARN_KEY';
/** The key used on a Vercel deployment whose `VERCEL_ENV` is not `production`. */
export const PHARN_PREVIEW_KEY_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY';

// On globalThis, so a copy of this module loaded through the other format (`require` next to an
// `import`) sees the same mark. A worker thread has its own.
const MARK = Symbol.for('pharn-node-diagnostics.pharnKey');

type MarkedGlobal = { [MARK]?: true };

/** Records that this process has a key. Nothing takes it back. */
export function markPharnKey(): void {
  (globalThis as MarkedGlobal)[MARK] = true;
}

/**
 * Whether a key was marked or is in the environment now. A key found in the environment is marked
 * too, so the answer stays true after the variable is deleted.
 */
export function pharnKeySeen(): boolean {
  if (process.env[PHARN_KEY_VARIABLE] || process.env[PHARN_PREVIEW_KEY_VARIABLE]) markPharnKey();
  return (globalThis as MarkedGlobal)[MARK] === true;
}
