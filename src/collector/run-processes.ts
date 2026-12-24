import { MAX_COUNTED_OTHER_PIDS } from './record-guard.js';
import { createRequestMeter, type RequestMeter } from './request-meter.js';

// CORE-1127: one stream can carry several processes (a cluster, an app and its forks). Windows and
// spans follow one of them; errors and request counts are kept from all, each on the commit its own
// process named.

/** What one `consume()` run knows about one process on its stream. */
export type RunProcess = {
  /** The commit in the process's latest header line; undefined until (and unless) one names it. */
  commit: string | undefined;
  readonly meter: RequestMeter;
};

/**
 * One run's processes by pid: call it with `undefined` for the followed process, which also stands
 * for lines without a `pid` (an older agent), else with the other process's pid.
 *
 * At most MAX_COUNTED_OTHER_PIDS others are remembered; past that the one heard from least recently
 * is forgotten, so short-lived forks never cost a long-lived worker the commit its header line named
 * once. A forgotten process that writes again starts over, with no commit.
 */
export function createRunProcesses(
  onRequests: (requests: number, dropped: number, commit: string | undefined) => void,
): (other: number | undefined) => RunProcess {
  const create = (): RunProcess => {
    const created: RunProcess = {
      commit: undefined,
      meter: createRequestMeter((requests, dropped) => {
        onRequests(requests, dropped, created.commit);
      }),
    };
    return created;
  };
  const followed = create();
  /** In the order last heard from: a Map keeps insertion order. */
  const others = new Map<number, RunProcess>();
  return (other) => {
    if (other === undefined) {
      return followed;
    }
    const found = others.get(other) ?? create();
    others.delete(other);
    others.set(other, found);
    if (others.size > MAX_COUNTED_OTHER_PIDS) {
      const [oldest] = others.keys();
      others.delete(oldest as number);
    }
    return found;
  };
}
