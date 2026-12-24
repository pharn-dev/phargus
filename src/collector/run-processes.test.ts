import { describe, expect, it } from 'vitest';
import { MAX_COUNTED_OTHER_PIDS } from './record-guard.js';
import { createRunProcesses } from './run-processes.js';

// CORE-1127: each process on a stream has its own commit and request count.

const COMMIT = 'abcdef1';
const OTHER_COMMIT = 'abcdef2';

function sample(requests: number): Record<string, unknown> {
  return { timestamp: 1000, requests };
}

describe('the processes of one run', () => {
  it('counts each process’s requests on its own commit; a header restarts only its own count', () => {
    const added: unknown[] = [];
    const processOf = createRunProcesses((requests, dropped, commit) => {
      added.push([requests, dropped, commit]);
    });
    const start = (other: number | undefined, commit: string): void => {
      processOf(other).commit = commit;
      processOf(other).meter.header();
    };
    start(undefined, COMMIT);
    start(8, OTHER_COMMIT);
    processOf(undefined).meter.sample(sample(10));
    processOf(8).meter.sample(sample(3));
    start(8, COMMIT);
    processOf(8).meter.sample(sample(4));
    processOf(undefined).meter.sample(sample(12));
    expect(added).toEqual([
      [10, 0, COMMIT],
      [3, 0, OTHER_COMMIT],
      [4, 0, COMMIT],
      [2, 0, COMMIT],
    ]);
  });

  it('past the cap forgets the process heard from least recently, never the followed or an active one', () => {
    const processOf = createRunProcesses(() => undefined);
    const LONG_LIVED = 1;
    const SILENT = 2;
    processOf(undefined).commit = COMMIT;
    processOf(LONG_LIVED).commit = COMMIT;
    processOf(SILENT).commit = COMMIT;
    for (let fork = 0; fork < MAX_COUNTED_OTHER_PIDS * 2; fork += 1) {
      processOf(1000 + fork);
      processOf(LONG_LIVED);
    }
    expect(processOf(undefined).commit).toBe(COMMIT);
    expect(processOf(LONG_LIVED).commit).toBe(COMMIT);
    // It wrote nothing while the others came and went: it starts over, with no commit.
    expect(processOf(SILENT).commit).toBeUndefined();
  });
});
