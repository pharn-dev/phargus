import { describe, expect, it } from 'vitest';
import { APP_SCRIPT } from './ui/app-script.js';
import { renderPage } from './ui/page.js';

type DomElement = {
  textContent: string | null;
  hidden: boolean;
};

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

type Kinds = { minor: number; major: number; incremental: number; weakcb: number };

const GC_TEXT = '4 collections · 3.0 ms total pause · 2.0 ms max';

/** A window event ending at `end`, with `gc.kinds` when given. */
function windowFrame(end: number, kinds?: Kinds): string {
  const w = {
    start: end - 1000,
    end,
    count: 10,
    late: 0,
    eventLoop: { max: 2_000_000, p99: 1_500_000, mean: 500_000 },
    memory: { heapUsedLast: 1, heapUsedMax: 1, rssLast: 1, rssMax: 1 },
    gc: { count: 4, totalPause: 3_000_000, maxPause: 2_000_000, kinds },
    backpressure: { events: 0, totalStall: 0, maxStall: 0 },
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

describe('dashboard GC card counts by kind', () => {
  it('shows the counts by kind under the GC figure, and hides them for a window without them', async () => {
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
      const gc = document.getElementById('gc');
      const kinds = document.getElementById('gc-kinds');
      const status = document.getElementById('status');
      if (gc === null || kinds === null || status === null) {
        throw new Error('the page is missing the GC or status element');
      }
      expect(kinds.hidden).toBe(true);
      const script = document.createElement('script');
      script.textContent = APP_SCRIPT;
      document.body?.appendChild(script);
      await until(() => status.textContent === 'live', 'the stream to connect');
      const encoder = new TextEncoder();
      const end = Date.now();

      controller?.enqueue(
        encoder.encode(windowFrame(end, { minor: 3, major: 1, incremental: 0, weakcb: 0 })),
      );
      await until(() => !kinds.hidden, 'the counts by kind');
      expect(kinds.textContent).toBe('3 minor · 1 major · 0 incremental · 0 weakcb');
      expect(gc.textContent).toBe(GC_TEXT);

      controller?.enqueue(encoder.encode(windowFrame(end + 1000)));
      await until(() => kinds.hidden, 'the counts by kind to be hidden');
      expect(gc.textContent).toBe(GC_TEXT);
      controller?.close();
    } finally {
      await window.happyDOM.close();
    }
  });
});
