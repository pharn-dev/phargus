/** Whether two addresses are one endpoint: the same scheme, host, port and path, but for a last `/`. */
export function isSameEndpoint(a: URL, b: URL): boolean {
  const endpoint = ({ origin, pathname }: URL): string => origin + pathname.replace(/\/$/, '');
  return endpoint(a) === endpoint(b);
}
