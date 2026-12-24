import { gzip } from 'node:zlib';
import {
  MAX_RESPONSE_BODY_BYTES,
  createRequestSignal,
  discardResponseBody,
  isRedirect,
} from '../collector/http-response.js';
import { requestFailureReason } from '../collector/http-request.js';

export type OtlpTarget = {
  url: string;
  /** Scheme, host and port only; the sole part of the URL ever put in an error message. */
  origin: string;
  headers: Record<string, string>;
  timeoutMs: number;
  /** How each batch's body is sent. */
  compression: 'gzip' | 'none';
};

/**
 * The outcome of one POST. `ok` is a 2xx answer; `rejected` is set when its body carried a
 * populated `partialSuccess` (the count of rejected spans or data points, 0 when only a message
 * came). `retry` marks a failure worth another attempt; `retryAfterMs` is the server's own wait.
 */
export type OtlpAttempt =
  | { ok: true; rejected: number | undefined }
  | { ok: false; error: Error; retry: boolean; retryAfterMs: number | undefined };

/** The statuses the OTLP/HTTP specification says a client retries. */
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/** `Retry-After` as milliseconds: delay-seconds or an HTTP date. `undefined` when unusable. */
function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** A count that arrives as a number or as a decimal string (OTLP JSON encodes int64 as string). */
function toCount(value: unknown): number {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : 0;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
  }
  return 0;
}

/**
 * Reads at most `MAX_RESPONSE_BODY_BYTES` of a 2xx body and returns the rejected count of a
 * populated `partialSuccess`, or `undefined` (no partial success, or a body that is not JSON).
 * The server's `errorMessage` is never returned.
 */
async function readPartialSuccess(response: Response): Promise<number | undefined> {
  const body = response.body;
  if (body === null) return undefined;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value: unknown = chunk.value;
      if (!(value instanceof Uint8Array)) return undefined;
      read += value.byteLength;
      if (read > MAX_RESPONSE_BODY_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const partial = (parsed as { partialSuccess?: unknown }).partialSuccess;
  if (typeof partial !== 'object' || partial === null) return undefined;
  const fields = partial as Record<string, unknown>;
  const rejected = toCount(fields['rejectedSpans']) + toCount(fields['rejectedDataPoints']);
  const hasMessage = typeof fields['errorMessage'] === 'string' && fields['errorMessage'] !== '';
  return rejected > 0 || hasMessage ? rejected : undefined;
}

/**
 * Makes the function that compresses one exporter's bodies in libuv's thread pool, one at a time;
 * its calls must not overlap. A call rejects when zlib fails, after `timeoutMs`, or when `abort`
 * fires, whichever is first; a result that comes later is ignored. zlib cannot cancel a job, so the
 * next call waits, inside its own limit, for one that is still running, and starts none if the limit
 * comes first. Only the origin and a fixed text appear in the message; zlib's own error, which never
 * quotes the body, is the `cause`.
 */
export function createBodyCompressor(
  target: OtlpTarget,
  abort: AbortSignal,
): (json: string) => Promise<Buffer> {
  /** True while zlib has a job, also one whose call has already rejected. */
  let running = false;
  /** Wakes the call that waits for that job. Replaced, not chained: a call that gave up is freed. */
  let wake = (): void => undefined;
  return async (json) => {
    const limit = createRequestSignal(target.timeoutMs, abort);
    const failure = (message: string, options?: ErrorOptions): Error =>
      new Error(`OTLP export to ${target.origin} failed: ${message}`, options);
    const stopped = new Promise<never>((_resolve, reject) => {
      const stop = (): void => {
        const timedOut = `compressing timed out after ${String(target.timeoutMs)}ms`;
        reject(failure(abort.aborted ? 'aborted by close()' : timedOut));
      };
      limit.signal.addEventListener('abort', stop, { once: true });
    });
    try {
      if (running) {
        const ended = new Promise<void>((resolve) => {
          wake = resolve;
        });
        await Promise.race([ended, stopped]);
      }
      running = true;
      const job = new Promise<Buffer>((resolve, reject) => {
        gzip(json, (error, body) => {
          if (error === null) resolve(body);
          else reject(failure('the batch could not be compressed', { cause: error }));
        });
      }).finally(() => {
        running = false;
        wake();
      });
      return await Promise.race([job, stopped]);
    } finally {
      limit.dispose();
    }
  };
}

/**
 * Sends one OTLP JSON body, as text or already gzipped (a Buffer), with a single POST. Never throws
 * or rejects. Only the origin appears in messages, never the path, query, headers, or the server's
 * message, which may carry a credential. A redirect is never followed (it is a failure, and the
 * redirect target is never contacted). A failure says whether it is worth a retry: a 429, 502, 503
 * or 504, a network error and a timeout are; nothing else is. `abort`, when given, cancels the
 * request early (used by a bounded `close()`) and is never retried.
 */
export async function postOtlpJson(
  target: OtlpTarget,
  body: string | Buffer,
  abort?: AbortSignal,
): Promise<OtlpAttempt> {
  const request = createRequestSignal(target.timeoutMs, abort);
  const fail = (
    message: string,
    retry: boolean,
    cause?: unknown,
    retryAfterMs?: number,
  ): OtlpAttempt => ({
    ok: false,
    error: new Error(
      `OTLP export to ${target.origin} failed: ${message}`,
      cause === undefined ? undefined : { cause },
    ),
    retry,
    retryAfterMs,
  });
  try {
    const response = await fetch(target.url, {
      method: 'POST',
      headers: {
        ...target.headers,
        'content-type': 'application/json',
        ...(typeof body === 'string' ? {} : { 'content-encoding': 'gzip' }),
      },
      body,
      redirect: 'manual',
      signal: request.signal,
    });
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, rejected: await readPartialSuccess(response) };
    }
    await discardResponseBody(response, MAX_RESPONSE_BODY_BYTES);
    if (isRedirect(response)) {
      return fail(`redirect (status ${String(response.status)}) not followed`, false);
    }
    const retry = RETRYABLE_STATUSES.has(response.status);
    return fail(
      `status ${String(response.status)}`,
      retry,
      undefined,
      retry ? parseRetryAfter(response.headers.get('retry-after')) : undefined,
    );
  } catch (cause) {
    if (abort?.aborted === true) return fail('aborted by close()', false, cause);
    const name = cause instanceof Error ? cause.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      return fail(`timed out after ${String(target.timeoutMs)}ms`, true, cause);
    }
    // No cause: the platform's error can quote the URL or a header value.
    return fail(requestFailureReason(cause), true);
  } finally {
    request.dispose();
  }
}
