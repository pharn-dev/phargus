import { Transform } from 'node:stream';
import type { TransformCallback } from 'node:stream';
import type { AgentSample } from '../agent/index.js';
import { isErrorRecord } from '../agent/error-record.js';
import { isSpanRecord } from '../agent/span-record.js';
import { addDeopt, closeDeopts, DeoptLine, openDeopts, type DeoptTally } from './deopts.js';
import {
  addError,
  addSample,
  closeWindow,
  openWindow,
  windowStartOf,
  type AggregatedWindow,
  type WindowAccumulator,
} from './window.js';
import { addRouteSpan, closeRoutes, openRoutes, type RouteTally } from './window-routes.js';

export type WindowAggregatorOptions = { windowMs: number };

/**
 * A sample more than this many windows older than the open window is a clock reset (an NTP step,
 * a VM resume), not a late sample: the open window is emitted and a new one starts at its time.
 */
export const MAX_LATE_WINDOWS = 60;

/**
 * Object-mode Transform: AgentSample, ErrorRecord, SpanRecord and DeoptLine in, AggregatedWindow
 * out, one window per aligned interval. Samples choose the windows. An error line goes to the window
 * open when it arrives, whatever its timestamp, so a process's last error lands in the window of its
 * last samples; it opens a window, at its own time, only when none is open. A deopt line carries
 * no time: it goes to the next window to close and never opens one, so deopts before the first
 * sample land in the first window, and input with no sample or error line has no window to list
 * them. A span with a route template goes by arrival in the same way, whatever its own times; one
 * without a template is ignored.
 */
export function createWindowAggregator(options: WindowAggregatorOptions): Transform {
  const { windowMs } = options;
  let open: WindowAccumulator | undefined;
  // Deopts since the last window closed, not tied to the open window.
  let deopts: DeoptTally | undefined;
  // Spans with a route template since the last window closed, the same way.
  let routes: RouteTally | undefined;

  const close = (window: WindowAccumulator): AggregatedWindow => {
    const closed = closeWindow(window, windowMs);
    if (deopts !== undefined) {
      closed.deopts = closeDeopts(deopts);
      deopts = undefined;
    }
    if (routes !== undefined) {
      closed.routes = closeRoutes(routes);
      routes = undefined;
    }
    return closed;
  };

  return new Transform({
    objectMode: true,
    transform(chunk: unknown, _encoding: BufferEncoding, callback: TransformCallback): void {
      try {
        if (chunk instanceof DeoptLine) {
          deopts ??= openDeopts();
          addDeopt(deopts, chunk);
          callback();
          return;
        }
        if (isSpanRecord(chunk)) {
          if (chunk.route !== undefined) {
            routes ??= openRoutes();
            addRouteSpan(routes, chunk.route, chunk.durationNs);
          }
          callback();
          return;
        }
        if (isErrorRecord(chunk)) {
          open ??= openWindow(windowStartOf(chunk.timestamp, windowMs));
          addError(open, chunk);
          callback();
          return;
        }
        const sample = chunk as AgentSample;
        const start = windowStartOf(sample.timestamp, windowMs);
        if (open === undefined) {
          open = openWindow(start);
        } else if (start < open.start && open.start - start <= MAX_LATE_WINDOWS * windowMs) {
          // Late: a closed window is never re-opened.
          open.late += 1;
          callback();
          return;
        } else if (start !== open.start) {
          // A later window, or a clock step back of more than MAX_LATE_WINDOWS windows.
          this.push(close(open));
          open = openWindow(start);
        }
        addSample(open, sample);
        callback();
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
    flush(callback: TransformCallback): void {
      try {
        if (open !== undefined) {
          this.push(close(open));
          open = undefined;
        }
        callback();
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });
}
