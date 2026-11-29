import { describe, expect, it } from 'vitest';
import { APP_SCRIPT } from './ui/app-script.js';
import { renderPage } from './ui/page.js';

type DomElement = {
  textContent: string | null;
  getAttribute(name: string): string | null;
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

const SHA = 'fa1eade47b73733d6312d5abfad33ce9e4068081';

/** A window event ending at `end`, with `commit` when given. */
function windowFrame(end: number, commit?: string): string {
  const w = {
    start: end - 1000,
    end,
    count: 10,
    late: 0,
    eventLoop: { max: 2_000_000, p99: 1_500_000, mean: 500_000 },
    memory: { heapUsedLast: 1, heapUsedMax: 1, rssLast: 1, rssMax: 1 },
    gc: { count: 1, totalPause: 1, maxPause: 1 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0 },
    ...(commit === undefined ? {} : { commit }),
  };
  return 'event: window\ndata: ' + JSON.stringify(w) + '\n\n';
}

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('timed out waiting for ' + what);
}

describe('dashboard header commit', () => {
  it('says the commit is unknown until a window names one, then shows the short sha, and unknown again for a window without one', async () => {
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
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    Object.assign(window, {
      requestAnimationFrame: (): number => 0,
      fetch: () => Promise.resolve({ status: 200, ok: true, body }),
    });
    try {
      const document = window.document;
      document.write(renderPage());
      const commit = document.getElementById('commit');
      const status = document.getElementById('status');
      if (commit === null || status === null) {
        throw new Error('the page is missing the commit or status element');
      }
      expect(commit.textContent).toBe('commit unknown');
      const script = document.createElement('script');
      script.textContent = APP_SCRIPT;
      document.body?.appendChild(script);
      await until(() => status.textContent === 'live', 'the stream to connect');
      const encoder = new TextEncoder();
      const end = Date.now();

      controller?.enqueue(encoder.encode(windowFrame(end, SHA)));
      await until(() => commit.textContent !== 'commit unknown', 'the commit');
      expect(commit.textContent).toBe('commit fa1eade');
      expect(commit.getAttribute('title')).toBe(SHA);

      controller?.enqueue(encoder.encode(windowFrame(end + 1000)));
      await until(() => commit.textContent === 'commit unknown', 'the commit to be unknown');
      expect(commit.getAttribute('title')).toBeNull();
      controller?.close();
    } finally {
      await window.happyDOM.close();
    }
  });
});
