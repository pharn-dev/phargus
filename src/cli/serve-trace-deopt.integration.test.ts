import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  cleanup,
  cliEnv,
  diagnostics,
  openEvents,
  repoRoot,
  startCli,
  tempDir,
  track,
  waitFor,
  waitForPort,
  windowsOf,
} from '../../test/support.js';
import type { AggregatedWindow } from '../collector/index.js';

const AGENT_ENTRY = join(repoRoot, 'dist', 'esm', 'agent', 'auto.js');
const WAIT_MS = 60_000;
const TEST_TIMEOUT_MS = 180_000;

// Each tick compiles a new addNumbers, optimizes it on integers, then calls it with strings, which
// deoptimizes it. The changing comment keeps V8 from reusing the previous tick's compiled code.
const APP_SOURCE = `
let n = 0;
setInterval(() => { n += 1; new Function('function addNumbers(a, b) { return a + b; } function run(c) { let t = 0; for (let i = 0; i < c; i += 1) t += addNumbers(i & 1023, 1); return t; } for (let k = 0; k < 200; k += 1) run(2000); addNumbers("a", "b"); // ' + n)(); }, 200);
`;

type DomElement = { textContent: string | null };

type TestWindow = {
  document: {
    write(html: string): void;
    createElement(tagName: string): DomElement;
    body: { appendChild(child: unknown): unknown } | null;
    getElementById(id: string): DomElement | null;
  };
  happyDOM: { close(): Promise<void> };
};

type HappyDomModule = {
  Window: new (options: { url: string; settings: Record<string, boolean> }) => TestWindow;
};

/** The body the running CLI serves at `path`. */
async function served(port: number, path: string): Promise<string> {
  const response = await openEvents(port, {}, path);
  await response.ended;
  expect(response.statusCode, path).toBe(200);
  return response.body();
}

/** The text of the served page's deoptimizations list once the page has read `sseBody`. */
async function deoptsShownFor(port: number, sseBody: string): Promise<string> {
  const html = await served(port, '/');
  const appScript = await served(port, '/app.js');
  const happyDom = (await import('happy-dom')) as unknown as HappyDomModule;
  const window = new happyDom.Window({
    url: 'http://dashboard.test/',
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
    },
  });
  try {
    // The stream stays open: a closed one makes the page reconnect and clear the list.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sseBody));
      },
    });
    Object.assign(window, {
      requestAnimationFrame: (): number => 0,
      fetch: () => Promise.resolve({ status: 200, ok: true, body }),
    });
    const document = window.document;
    document.write(html);
    const script = document.createElement('script');
    script.textContent = appScript;
    document.body?.appendChild(script);
    const shown = (): string => document.getElementById('deopts')?.textContent ?? '';
    await waitFor(() => shown() !== '', 5_000, 'the page to list a deopt');
    return shown();
  } finally {
    await window.happyDOM.close();
  }
}

afterAll(cleanup, 60_000);

describe('pharn-node-diagnostics serve with node --trace-deopt', () => {
  it(
    'shows a deoptimized function in the windows and on the dashboard, and passes the lines through',
    async () => {
      const cli = startCli(['serve', '--port', '0']);
      const app = track(
        spawn(
          process.execPath,
          ['--trace-deopt', '--import', pathToFileURL(AGENT_ENTRY).href, '-e', APP_SOURCE],
          {
            cwd: tempDir('pharn-node-diagnostics-trace-deopt-app-'),
            env: cliEnv(),
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        ),
        'never-read',
      );
      // Expected once cleanup stops the processes; before that, a failed wait reports it.
      let pipeError: unknown;
      void pipeline(app.child.stdout, cli.child.stdin).catch((error: unknown) => {
        pipeError = error;
      });

      const port = await waitForPort(cli);
      const events = await openEvents(port);
      const listed = (): { name: string; count: number; reason: string } | undefined =>
        (windowsOf(events) as AggregatedWindow[])
          .flatMap((window) => window.deopts?.functions ?? [])
          .find((fn) => fn.name === 'addNumbers');
      await waitFor(
        () => listed() !== undefined,
        WAIT_MS,
        () =>
          `a window that lists addNumbers\nSSE body:\n${events.body().slice(-4000)}\n` +
          `cli stdout:\n${cli.stdout().slice(-4000)}\ncli stderr:\n${cli.stderr()}\n` +
          `app stderr:\n${app.stderr()}\npipe error: ${String(pipeError)}`,
      );

      expect(listed()?.count).toBeGreaterThanOrEqual(1);
      expect(listed()?.reason).not.toBe('');
      expect(await deoptsShownFor(port, events.body())).toContain('addNumbers');
      await waitFor(
        () => cli.stdout().includes('[bailout ('),
        WAIT_MS,
        () =>
          `a bailout line on the CLI's stdout\n${diagnostics(cli)}\npipe error: ${String(pipeError)}`,
      );
    },
    TEST_TIMEOUT_MS,
  );
});
