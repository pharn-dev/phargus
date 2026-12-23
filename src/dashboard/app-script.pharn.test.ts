import { describe, expect, it } from 'vitest';
import { APP_SCRIPT } from './ui/app-script.js';
import { renderPage } from './ui/page.js';

type DomElement = {
  textContent: string | null;
  hidden: boolean;
  childElementCount: number;
};

type TestWindow = {
  document: {
    write(html: string): void;
    createElement(tagName: string): DomElement & { textContent: string | null };
    body: { appendChild(child: unknown): unknown } | null;
    getElementById(id: string): DomElement | null;
  };
  happyDOM: { close(): Promise<void> };
};

type HappyDomModule = {
  Window: new (options: { url: string; settings: Record<string, boolean> }) => TestWindow;
};

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('timed out waiting for ' + what);
}

describe('dashboard header pharn.dev link', () => {
  it('shows the batches sent with no in-app frame once there are any, and hides them on a new connection', async () => {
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
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    Object.assign(window, {
      requestAnimationFrame: (): number => 0,
      // The page's reconnect wait, cut short.
      setTimeout: (callback: () => void) => setTimeout(callback, 0),
      fetch: () =>
        Promise.resolve({
          status: 200,
          ok: true,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              streams.push(controller);
            },
          }),
        }),
    });
    try {
      const document = window.document;
      document.write(renderPage());
      const pharn = document.getElementById('pharn');
      const status = document.getElementById('status');
      const alerts = document.getElementById('alerts');
      if (pharn === null || status === null || alerts === null) {
        throw new Error('the page is missing the pharn, status or alerts element');
      }
      const script = document.createElement('script');
      script.textContent = APP_SCRIPT;
      document.body?.appendChild(script);
      await until(() => status.textContent === 'live', 'the stream to connect');
      expect(pharn.hidden).toBe(true);

      const encoder = new TextEncoder();
      const send = (noInAppFrames: number): void =>
        streams
          .at(-1)
          ?.enqueue(encoder.encode(`event: pharn\ndata: ${JSON.stringify({ noInAppFrames })}\n\n`));
      send(1);
      await until(() => !pharn.hidden, 'the count');
      expect(pharn.textContent).toBe(
        'pharn.dev: 1 error batch sent with no in-app frame; check --repo-root',
      );
      send(2);
      await until(() => pharn.textContent?.includes('2 error batches') === true, 'the new count');
      expect(alerts.childElementCount).toBe(0);
      expect(status.textContent).toBe('live');

      // A restarted serve counts from 0 and sends nothing until there is something to show.
      streams.at(-1)?.close();
      await until(() => streams.length === 2 && status.textContent === 'live', 'the reconnect');
      expect(pharn.hidden).toBe(true);
    } finally {
      await window.happyDOM.close();
    }
  });
});
