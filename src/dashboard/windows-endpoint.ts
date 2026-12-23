import type { ServerResponse } from 'node:http';
import type { WindowPersistence } from '../collector/index.js';
import { plain } from './plain-response.js';

/** The most windows one `GET /windows` answers: as many as the page's sparklines hold live. */
export const MAX_OLDER_WINDOWS = 300;

/** Answers not yet finished (being read, or not taken by their client); past this a request gets `503`. */
const MAX_UNFINISHED_ANSWERS = 4;

/**
 * `GET /windows?before=<ms>`: the newest persisted windows that start before `before`, in file
 * order, as `{ "windows": [...] }`, without their errors and routes. Each request scans the persisted
 * file, so one read runs at a time; it stops when its client leaves or the server closes. The caller
 * has already checked Host, origin and credentials; the file path comes from the collector, never
 * from the request.
 */
export function createWindowsEndpoint(
  persistence: WindowPersistence,
  report: (error: Error) => void,
): (res: ServerResponse, before: string | null) => void {
  let reading = false;
  let failing = false;
  const unfinished = new Set<ServerResponse>();

  const answer = async (
    res: ServerResponse,
    before: number,
    signal: AbortSignal,
  ): Promise<void> => {
    try {
      const windows = await persistence.readBefore(before, MAX_OLDER_WINDOWS, signal);
      failing = false;
      // The page shows no errors or routes of older windows, and they can be most of the bytes.
      for (const window of windows) {
        delete window.errors;
        delete window.routes;
      }
      plain(res, 200, JSON.stringify({ windows }), {
        'content-type': 'application/json; charset=utf-8',
      });
    } catch (error) {
      if (signal.aborted) {
        return; // The client left: nobody to answer, and not a failure.
      }
      // Only the first of a run of failures: a client can ask as often as it likes.
      if (!failing) {
        failing = true;
        report(error instanceof Error ? error : new Error(String(error)));
      }
      plain(res, 500, 'could not read the persisted windows\n');
    } finally {
      reading = false;
    }
  };

  return (res, before) => {
    if (before === null || !/^\d{1,16}$/.test(before) || !Number.isSafeInteger(Number(before))) {
      plain(res, 400, 'before must be a time in epoch milliseconds\n');
      return;
    }
    if (reading) {
      plain(res, 503, 'another read of the persisted windows is running\n');
      return;
    }
    if (unfinished.size >= MAX_UNFINISHED_ANSWERS) {
      plain(res, 503, 'too many unfinished answers\n');
      return;
    }
    unfinished.add(res);
    const left = new AbortController();
    const onClose = (): void => {
      unfinished.delete(res);
      left.abort();
    };
    // Both: a pipelined request still waiting its turn gets no `close` on its response, and one
    // whose body never arrives gets none itself.
    res.once('close', onClose);
    res.req.once('close', onClose);
    reading = true;
    void answer(res, Number(before), left.signal);
  };
}
