import type { ServerResponse } from 'node:http';
import type { WindowPersistence } from '../collector/index.js';
import { plain } from './plain-response.js';

/** The most windows one `GET /windows` answers: as many as the page's sparklines hold live. */
export const MAX_OLDER_WINDOWS = 300;

/**
 * `GET /windows?before=<ms>`: the newest persisted windows that start before `before`, in file
 * order, as `{ "windows": [...] }`. Each request scans the persisted file, so one read runs at a
 * time and a request during it gets `503`. The caller has already checked Host, Origin and
 * credentials; the file path comes from the collector, never from the request.
 */
export function createWindowsEndpoint(
  persistence: WindowPersistence,
  report: (error: Error) => void,
): (res: ServerResponse, before: string | null) => void {
  let reading = false;

  // The client may leave while the file is read; answering it then is neither possible nor an error.
  const reply = (...args: Parameters<typeof plain>): void => {
    const [res] = args;
    if (!res.destroyed && !res.headersSent) {
      plain(...args);
    }
  };

  const answer = async (res: ServerResponse, before: number): Promise<void> => {
    try {
      const windows = await persistence.readBefore(before, MAX_OLDER_WINDOWS);
      reply(res, 200, JSON.stringify({ windows }), {
        'content-type': 'application/json; charset=utf-8',
      });
    } catch (error) {
      report(error instanceof Error ? error : new Error(String(error)));
      reply(res, 500, 'could not read the persisted windows\n');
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
    reading = true;
    void answer(res, Number(before));
  };
}
