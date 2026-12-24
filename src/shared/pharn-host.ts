const PHARN_HOST = /(?:^|\.)pharn\.dev\.?$/;

/**
 * Whether `hostname`, as `URL.hostname` gives it (lowercase), is pharn.dev or a subdomain of it.
 * pharn.dev takes metadata only (decision 0003).
 */
export function isPharnHost(hostname: string): boolean {
  return PHARN_HOST.test(hostname);
}
