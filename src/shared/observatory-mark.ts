// Whether `@pharn-dev/phargus/observatory` runs in this process. It sends every error the agent
// records, so `reportNextError` then leaves the sending to it. It is here because `src/pharn` does
// not import `src/observatory`.

// On globalThis, so a copy of this module loaded through the other format (`require` next to an
// `import`) sees the same mark. A worker thread has its own.
const MARK = Symbol.for('phargus.observatory.runs');

type MarkedGlobal = { [MARK]?: true };

/** Records that the observatory started. Nothing takes it back, `close()` included. */
export function markObservatoryRuns(): void {
  (globalThis as MarkedGlobal)[MARK] = true;
}

/** Whether the observatory started in this process. */
export function observatoryRuns(): boolean {
  return (globalThis as MarkedGlobal)[MARK] === true;
}
