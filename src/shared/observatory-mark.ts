// Whether `pharn-node-diagnostics/observatory` started in this process. It sends every error its agent
// takes, so `reportNextError` leaves the sending to it while that agent takes errors
// (`capturesErrors` in `src/agent/capture-error.ts`). It is here because `src/pharn` does not import
// `src/observatory`.

// On globalThis, so a copy of this module loaded through the other format (`require` next to an
// `import`) sees the same mark. A worker thread has its own.
const MARK = Symbol.for('pharn-node-diagnostics.observatory.runs');

type MarkedGlobal = { [MARK]?: true };

/**
 * Records that the observatory started. Nothing takes it back, `close()` included: the mark says that
 * the agent is the observatory's, not that it still runs.
 */
export function markObservatoryRuns(): void {
  (globalThis as MarkedGlobal)[MARK] = true;
}

/** Whether the observatory started in this process. */
export function observatoryRuns(): boolean {
  return (globalThis as MarkedGlobal)[MARK] === true;
}
