import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One request the test receiver got. */
export type IntakeRequest = {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
};

/** A loopback HTTP receiver: records every request, answers with `respond`. */
export type Intake = {
  url: string;
  requests: IntakeRequest[];
  /** Sets how the next requests are answered (default 202). */
  respond: (handler: (res: ServerResponse) => void) => void;
  close: () => Promise<void>;
};

export async function startIntake(): Promise<Intake> {
  const requests: IntakeRequest[] = [];
  let handler = (res: ServerResponse): void => {
    res.writeHead(202).end();
  };
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      handler(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/api/v1/errors`,
    requests,
    respond: (next) => {
      handler = next;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
