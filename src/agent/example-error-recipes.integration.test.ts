import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  cliEnv,
  diagnostics,
  EVENT_TIMEOUT_MS,
  HTTP_TIMEOUT_MS,
  repoRoot,
  STARTUP_TIMEOUT_MS,
  stopCli,
  tempDir,
  track,
  waitFor,
  waitForStderr,
} from '../../test/support.js';
import type { ErrorRecord } from './error-record.js';
import type { SpanRecord } from './span-record.js';

// The Fastify plugin (CORE-1149) and the Next.js recipe (CORE-521), each run as its example app: a
// route throws, the plugin or the framework-shaped hook hands the error to the agent, the app answers
// 500, and the agent's output holds one handled error line with the trace id of that request's span.
// Both also carry the route's template (the Next.js recipe since CORE-1151).

afterAll(cleanup, 60_000);

const dir = tempDir('pharn-node-diagnostics-recipes-');

function httpGet(port: number, path: string): Promise<number> {
  return new Promise((done, fail) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', agent: false },
      (response) => {
        response.on('error', fail);
        response.on('end', () => {
          done(response.statusCode ?? 0);
        });
        response.resume();
      },
    );
    request.on('error', fail);
    request.setTimeout(HTTP_TIMEOUT_MS, () => {
      request.destroy(new Error(`GET ${path} timed out`));
    });
    request.end();
  });
}

function linesOf(file: string): Record<string, unknown>[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((line) => line.startsWith('{') && line.endsWith('}'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

type Recipe = {
  name: string;
  entry: string;
  route: string;
  /** The route template the error and the span carry, when the recipe records one. */
  template?: string;
  listening: RegExp;
};

const RECIPES: Recipe[] = [
  {
    name: 'Fastify pharnNodeDiagnosticsPlugin',
    entry: 'examples/fastify-app/app.mjs',
    route: '/orders/42',
    template: '/orders/:id',
    listening: /\[fastify-app\] listening on http:\/\/127\.0\.0\.1:(\d+)/,
  },
  {
    name: 'Next.js instrumentation onRequestError',
    entry: 'examples/nextjs-app/server.mjs',
    route: '/api/boom/42',
    template: '/api/boom/[id]',
    listening: /\[nextjs-app\] listening on http:\/\/127\.0\.0\.1:(\d+)/,
  },
];

describe('examples: captureError recipes', () => {
  for (const recipe of RECIPES) {
    it(`${recipe.name}: the route answers 500 and the agent writes one handled error with the span's traceId`, async () => {
      const output = join(dir, `${recipe.entry.split('/')[1] ?? 'app'}.ndjson`);
      const run = track(
        spawn(process.execPath, [recipe.entry], {
          cwd: repoRoot,
          env: cliEnv({
            APP_PORT: '0',
            PHARN_NODE_DIAGNOSTICS_OUTPUT: output,
            PHARN_NODE_DIAGNOSTICS_INTERVAL_MS: '100',
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      );
      try {
        const port = Number((await waitForStderr(run, recipe.listening, STARTUP_TIMEOUT_MS))[1]);
        await waitFor(
          () => linesOf(output).some((line) => line['type'] === undefined),
          STARTUP_TIMEOUT_MS,
          () => `the agent's first sample line\n${diagnostics(run)}`,
        );

        expect(await httpGet(port, recipe.route)).toBe(500);

        const spanName = `GET ${recipe.route}`;
        await waitFor(
          () => {
            const lines = linesOf(output);
            return (
              lines.some((line) => line['type'] === 'error') &&
              lines.some((line) => line['type'] === 'span' && line['name'] === spanName)
            );
          },
          EVENT_TIMEOUT_MS,
          () => `an error line and the ${spanName} span\n${readFileSync(output, 'utf8')}`,
        );
        const lines = linesOf(output);
        const errors = lines.filter((line) => line['type'] === 'error') as unknown as ErrorRecord[];
        const spans = lines.filter(
          (line) => line['type'] === 'span' && line['name'] === spanName,
        ) as unknown as SpanRecord[];
        expect(errors).toHaveLength(1);
        expect(spans).toHaveLength(1);
        expect(spans[0]?.statusCode).toBe(500);
        expect(errors[0]).toMatchObject({ origin: 'handled', class: 'Error' });
        expect(errors[0]?.traceId).toBe(spans[0]?.traceId);
        expect(errors[0]?.route).toBe(recipe.template);
        expect(spans[0]?.route).toBe(recipe.template);
        expect(errors[0]?.frames[0]?.file).toContain(recipe.entry.split('/')[1]);
      } finally {
        await stopCli(run);
      }
    }, 60_000);
  }
});
