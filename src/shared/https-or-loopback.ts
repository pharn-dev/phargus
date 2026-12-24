const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a pharn.dev key may be sent to `url`: `https:`, or `http:` to a loopback host (for tests).
 * Narrower than the dashboard's `isLoopbackHost`, which also takes other spellings of loopback.
 */
export function isHttpsOrLoopback(url: URL): boolean {
  return (
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
  );
}
