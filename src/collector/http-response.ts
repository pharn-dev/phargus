/** Response body bytes read (and discarded) before the rest of the body is cancelled. */
export const MAX_RESPONSE_BODY_BYTES = 64 * 1024;

/** True for a 3xx response. Requests use `redirect: 'manual'`, so a redirect is never followed. */
export function isRedirect(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
}

/**
 * Consumes a fetch response body without buffering it: reads and discards at most `maxBytes`,
 * then cancels the rest. A large or endless body costs no memory, and the body is always
 * consumed or cancelled so the connection is released. Rejects if reading fails (for example
 * when the request signal aborts mid-body).
 */
export async function discardResponseBody(
  response: Response,
  maxBytes: number = MAX_RESPONSE_BODY_BYTES,
): Promise<void> {
  const body = response.body;
  if (body === null) return;
  const reader = body.getReader();
  let read = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      // fetch body chunks are Uint8Array; the platform typings declare the stream untyped, so
      // anything else is treated as over the cap and cancels the body.
      const value: unknown = chunk.value;
      read += value instanceof Uint8Array ? value.byteLength : maxBytes + 1;
      if (read > maxBytes) {
        await reader.cancel();
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** `Retry-After` as milliseconds: delay-seconds or an HTTP date. `undefined` when unusable. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  // `Date.now()` for a date only: Next.js aborts a Cache Components prerender that reads it.
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

export type RequestSignal = { readonly signal: AbortSignal; dispose(): void };

/**
 * A per-request signal that aborts with a `TimeoutError` after `timeoutMs`, or as soon as
 * `parent` aborts. Call `dispose()` once the request (including its body) is done. Built by hand
 * rather than with `AbortSignal.any`, so a long-lived `parent` never accumulates dependents.
 */
export function createRequestSignal(timeoutMs: number, parent?: AbortSignal): RequestSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, timeoutMs);
  const onParentAbort = (): void => {
    controller.abort(parent?.reason);
  };
  if (parent !== undefined) {
    if (parent.aborted) onParentAbort();
    else parent.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose(): void {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}
