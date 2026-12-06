export interface Sparkline {
  /** One SVG `points` value per series, in the order given. */
  readonly points: readonly string[];
  /** The largest value across every series (0 when there are none). */
  readonly max: number;
}

/**
 * Lays series out as sparkline polylines in a `slots` by `height` box: one x unit per value,
 * right-aligned so the newest value sits at x = slots - 1, and y scaled to the max across all
 * series (0 at the bottom). Pure and DOM-free.
 *
 * The dashboard client embeds this function through `Function.prototype.toString()`, so it must stay
 * self-contained: nothing refers to a module-level binding, and the body holds no backtick and no
 * dollar-brace sequence.
 */
export function buildSparkline(
  series: readonly (readonly number[])[],
  slots: number,
  height: number,
): Sparkline {
  let max = 0;
  for (const values of series) {
    for (const value of values) {
      max = Math.max(max, value);
    }
  }
  const points = series.map((values) => {
    const offset = slots - values.length;
    return values
      .map((value, i) => {
        const y = max > 0 ? height - Math.round((value * height) / max) : height;
        return offset + i + ',' + y;
      })
      .join(' ');
  });
  return { points, max };
}

/**
 * The x of each commit change in a sparkline of `slots` slots, laid out as `buildSparkline` lays
 * out the same windows: a window whose commit differs from the last earlier window naming one is
 * marked at its own x. A window naming no commit neither marks nor resets. Pure and DOM-free, and
 * embedded in the dashboard client the same way as `buildSparkline`.
 */
export function buildCommitMarks(
  commits: readonly (string | undefined)[],
  slots: number,
): number[] {
  const marks: number[] = [];
  const offset = slots - commits.length;
  let last: string | undefined;
  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i];
    if (commit === undefined) continue;
    if (last !== undefined && commit !== last) marks.push(offset + i);
    last = commit;
  }
  return marks;
}
