import { refuseUrlCredentials, requestFailureReason } from '../collector/http-request.js';
import {
  createRequestSignal,
  discardResponseBody,
  isRedirect,
  parseRetryAfter,
} from '../collector/http-response.js';
import { isHttpsOrLoopback } from '../shared/https-or-loopback.js';
import { markPharnKey } from '../shared/pharn-key.js';
import { USER_AGENT } from '../shared/sdk.js';
import type { PharnPayload, PharnPayloadV2 } from './payload.js';

/** Where error groups go when no address is given: pharn.dev's intake. */
export const DEFAULT_PHARN_URL = 'https://pharn.dev/api/v1/errors';

const DEFAULT_TIMEOUT_MS = 10_000;
/** A key is visible ASCII, at most this long: it travels in a header. */
const KEY_PATTERN = /^[\x21-\x7e]{1,512}$/;

export type PharnSenderOptions = {
  /** The key from pharn.dev. Sent as `Authorization: Bearer <key>`, never in the URL or a message. */
  key: string;
  /**
   * The intake address (default DEFAULT_PHARN_URL). `https:`, or `http:` to a loopback host
   * (`localhost`, `127.0.0.1`, `[::1]`) for tests. A URL with a username or password is refused.
   */
  url?: string;
  /** Per-request timeout in ms (default 10000). */
  timeoutMs?: number;
};

/** How one request ended. `reason` names the origin, never the path, query or key. */
export type PharnSendResult =
  | { ok: true; status: number }
  | {
      ok: false;
      /** The HTTP status, when the server answered. */
      status?: number;
      /** A network error, a timeout, a 5xx, a 408 or a 429: worth another attempt later. */
      retry: boolean;
      /** A 401 or 403: the key was refused. */
      unauthorized: boolean;
      /** A 429's `retry-after`, in ms, when the intake sent a usable one. */
      retryAfterMs?: number;
      reason: string;
    };

export type PharnSender = {
  /** Scheme, host and port of the intake: the only part of the address a message names. */
  readonly origin: string;
  /**
   * POSTs `payload` once. Never rejects and never throws: every outcome is a PharnSendResult. A
   * redirect is not followed, and the response body is discarded unread: once the intake answered,
   * its status is the outcome, even when the body then fails to arrive. `signal` aborts it early.
   */
  send(payload: PharnPayload | PharnPayloadV2, signal?: AbortSignal): Promise<PharnSendResult>;
};

/** What a sender needs, checked. `url` and `key` go into a request, never into a message. */
type CheckedSenderOptions = { key: string; url: string; origin: string; timeoutMs: number };

/**
 * Checks a sender's options, with `address` as the URL, and marks this process as having a key (`src/shared/pharn-key.ts`).
 * Throws a TypeError or RangeError that names the option but never its value.
 */
export function checkSenderOptions(
  options: PharnSenderOptions,
  address: string,
): CheckedSenderOptions {
  const { key } = options;
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    throw new TypeError('pharn: key must be 1 to 512 visible ASCII characters');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('pharn: timeoutMs must be a positive safe integer');
  }
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch (error) {
    throw new TypeError('pharn: url is not a valid URL', { cause: error });
  }
  refuseUrlCredentials('pharn', parsed);
  if (!isHttpsOrLoopback(parsed)) {
    throw new TypeError('pharn: url must be https:, or http: to a loopback host');
  }
  markPharnKey();
  return { key, url: parsed.href, origin: parsed.origin, timeoutMs };
}

/**
 * One request sender for the pharn.dev link, used by the collector listener and usable in-process
 * (for example from a serverless error hook, handing the promise to the platform's `waitUntil`).
 * Once the options are accepted, this process counts as having a key: every OTLP exporter in it
 * (`src/otel`) sends its `metadata` profile from its next batch on. Throws a TypeError or RangeError
 * for a bad option, naming the option but never its value.
 */
export function createPharnSender(options: PharnSenderOptions): PharnSender {
  const { key, url, origin, timeoutMs } = checkSenderOptions(
    options,
    options.url ?? DEFAULT_PHARN_URL,
  );
  const headers: [string, string][] = [
    ['authorization', `Bearer ${key}`],
    ['content-type', 'application/json'],
    ['user-agent', USER_AGENT],
  ];

  async function send(
    payload: PharnPayload | PharnPayloadV2,
    signal?: AbortSignal,
  ): Promise<PharnSendResult> {
    const request = createRequestSignal(timeoutMs, signal);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: request.signal,
      });
      const { status } = response;
      // The status alone says how the request ended. A body that then fails to arrive must not turn
      // a 2xx into a failure (the same errors sent again) or a refusal into one worth another try.
      await discardResponseBody(response).catch(() => undefined);
      if (status >= 200 && status < 300) return { ok: true, status };
      const retryAfterMs =
        status === 429 ? parseRetryAfter(response.headers.get('retry-after')) : undefined;
      const failed = (reason: string, retry: boolean): PharnSendResult => ({
        ok: false,
        status,
        retry,
        unauthorized: status === 401 || status === 403,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        reason: `sending to ${origin} failed: ${reason}`,
      });
      if (isRedirect(response))
        return failed(`redirect (status ${String(status)}) not followed`, false);
      if (status === 401 || status === 403) {
        return failed(`the key was refused (status ${String(status)})`, false);
      }
      return failed(`status ${String(status)}`, status >= 500 || status === 408 || status === 429);
    } catch (error) {
      const reason =
        signal?.aborted === true
          ? 'aborted'
          : error instanceof Error && error.name === 'TimeoutError'
            ? `timed out after ${String(timeoutMs)}ms`
            : // Never the platform's message: it can quote the URL or a header value.
              requestFailureReason(error);
      return {
        ok: false,
        retry: signal?.aborted !== true,
        unauthorized: false,
        reason: `sending to ${origin} failed: ${reason}`,
      };
    } finally {
      request.dispose();
    }
  }

  return { origin, send };
}
