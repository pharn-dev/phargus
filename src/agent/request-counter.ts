import { subscribe, unsubscribe } from 'node:diagnostics_channel';

const START_CHANNEL = 'http.server.request.start';

let requests = 0;

function onRequest(): void {
  requests += 1;
}

/**
 * Count every request that reaches one of this thread's HTTP or HTTPS servers, with or without
 * tracing (CORE-1147). Idempotent.
 */
export function startRequestCounter(): void {
  unsubscribe(START_CHANNEL, onRequest);
  subscribe(START_CHANNEL, onRequest);
}

export function stopRequestCounter(): void {
  unsubscribe(START_CHANNEL, onRequest);
}

/** Requests counted so far: a cumulative integer, never reset. */
export function requestCount(): number {
  return requests;
}
