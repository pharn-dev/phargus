import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { repoRoot } from '../../../test/support.js';

/** One request the test intake received. */
export type IntakeRequest = {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
};

/** A loopback stand-in for pharn.dev's intake: records every request, answers with `respond`. */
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

/** docs/schema/production-errors.v1.json or v2.json, parsed. */
export function readSchema(version: 1 | 2 = 1): Record<string, unknown> {
  return JSON.parse(
    readFileSync(
      join(repoRoot, 'docs', 'schema', `production-errors.v${String(version)}.json`),
      'utf8',
    ),
  ) as Record<string, unknown>;
}

/** Validates a body against that version's schema with ajv in strict mode, as pharn-app does. */
export function schemaErrors(body: unknown, version: 1 | 2 = 1): string[] {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  const validate = ajv.compile(readSchema(version));
  if (validate(body)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message ?? ''}`);
}
