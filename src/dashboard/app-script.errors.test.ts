import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_SCRIPT } from './ui/app-script.js';
import { renderPage } from './ui/page.js';

type DomElement = {
  textContent: string | null;
  className: string;
  hidden: boolean;
  children: ArrayLike<DomElement>;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  appendChild(child: DomElement): unknown;
};

type TestWindow = {
  document: {
    write(html: string): void;
    createElement(tagName: string): DomElement;
    body: DomElement | null;
    getElementById(id: string): DomElement | null;
  };
  happyDOM: { close(): Promise<void> };
};

type HappyDomModule = {
  Window: new (options: { url: string; settings: Record<string, boolean> }) => TestWindow;
};

/** The dashboard client in happy-dom, its clock and interval faked, fed by a hand-driven stream. */
type Page = {
  window: TestWindow;
  status: DomElement;
  send(text: string): void;
  close(): void;
};

const WINDOW_END = Date.UTC(2026, 10, 23, 10, 0, 1);

/** A window event one second long, ending at `end` (epoch milliseconds), with optional errors. */
function windowFrame(end: number, count = 10, errors?: unknown): string {
  const w = {
    start: end - 1000,
    end,
    count,
    late: 0,
    eventLoop: { max: 2_000_000, p99: 1_500_000, mean: 500_000 },
    memory: {
      heapUsedLast: 10_485_760,
      heapUsedMax: 10_485_760,
      rssLast: 52_428_800,
      rssMax: 52_428_800,
    },
    gc: { count: 1, totalPause: 1_000_000, maxPause: 1_000_000 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0 },
    ...(errors === undefined ? {} : { errors }),
  };
  return 'event: window\ndata: ' + JSON.stringify(w) + '\n\n';
}

/** Lets pending promise jobs and immediates run until the predicate holds. */
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('timed out waiting for ' + what);
}

async function openPage(): Promise<Page> {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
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
  let fetches = 0;
  Object.assign(window, {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    Date: globalThis.Date,
    requestAnimationFrame: (): number => 0,
    // The first fetch connects; a reconnect attempt never settles, so the page stays disconnected.
    fetch: () => {
      fetches += 1;
      return fetches === 1
        ? Promise.resolve({ status: 200, ok: true, body })
        : new Promise(() => undefined);
    },
  });

  const document = window.document;
  document.write(renderPage());
  const status = document.getElementById('status');
  if (status === null) {
    throw new Error('the page is missing the status element');
  }
  const script = document.createElement('script');
  script.textContent = APP_SCRIPT;
  document.body?.appendChild(script);
  await until(() => status.textContent === 'live', 'the stream to connect');

  const encoder = new TextEncoder();
  return {
    window,
    status,
    send(text) {
      controller?.enqueue(encoder.encode(text));
    },
    close() {
      controller?.close();
    },
  };
}

const ERROR = {
  timestamp: WINDOW_END - 10,
  origin: 'uncaught',
  class: 'TypeError',
  code: 'ERR_X',
  traceId: 'd'.repeat(32),
  frames: [{ file: '/app/a.js', line: 3, column: 9, function: 'handler' }],
};

function texts(page: Page, id: string): string[] {
  const list = page.window.document.getElementById(id);
  return Array.from(list?.children ?? []).map((item) => item.textContent ?? '');
}

describe('dashboard errors', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists the errors a window carries, newest first, with class, code, origin, top frame and trace id', async () => {
    const page = await openPage();
    try {
      const empty = page.window.document.getElementById('errors-empty');
      expect(empty?.hidden).toBe(false);
      page.send(windowFrame(WINDOW_END, 10, { count: 1, items: [ERROR] }));
      await until(() => texts(page, 'errors').length === 1, 'the error');
      expect(texts(page, 'errors')[0]).toBe(
        new Date(ERROR.timestamp).toISOString() +
          ' TypeError [ERR_X] (uncaught) at handler /app/a.js:3:9 · trace ' +
          'd'.repeat(32),
      );
      expect(empty?.hidden).toBe(true);

      const second = {
        ...ERROR,
        class: 'RangeError',
        message: 'shown',
        frames: [],
        code: undefined,
      };
      page.send(windowFrame(WINDOW_END + 1000, 10, { count: 3, items: [second] }));
      await until(() => texts(page, 'errors').length === 3, 'the second window');
      expect(texts(page, 'errors').slice(0, 2)).toEqual([
        '+2 more errors in this window',
        new Date(ERROR.timestamp).toISOString() +
          ' RangeError (uncaught): shown · trace ' +
          'd'.repeat(32),
      ]);
    } finally {
      await page.window.happyDOM.close();
    }
  });

  it('a handled error (captureError) is listed with origin handled, and capped ones show in the dropped line', async () => {
    const page = await openPage();
    try {
      const handled = { ...ERROR, origin: 'handled', code: undefined };
      const frame = windowFrame(WINDOW_END, 10, { count: 1, items: [handled] }).replace(
        '"backpressure"',
        '"dropped":{"samples":0,"spans":0,"errors":99990},"backpressure"',
      );
      page.send(frame);
      await until(() => texts(page, 'errors').length === 1, 'the handled error');
      expect(texts(page, 'errors')[0]).toBe(
        new Date(ERROR.timestamp).toISOString() +
          ' TypeError (handled) at handler /app/a.js:3:9 · trace ' +
          'd'.repeat(32),
      );
      const dropped = page.window.document.getElementById('dropped');
      expect(dropped?.hidden).toBe(false);
      expect(dropped?.textContent).toBe(
        'agent dropped 0 samples, 0 spans, 99990 handled errors over the rate cap',
      );
    } finally {
      await page.window.happyDOM.close();
    }
  });

  it('a window that holds only errors lists them and leaves the figures alone', async () => {
    const page = await openPage();
    try {
      const lag = page.window.document.getElementById('lag');
      page.send(windowFrame(WINDOW_END, 0, { count: 1, items: [ERROR] }));
      await until(() => texts(page, 'errors').length === 1, 'the error');
      expect(lag?.textContent).toBe('–');
    } finally {
      await page.window.happyDOM.close();
    }
  });
});

describe('dashboard rule alerts (CORE-1324)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists a rule alert with its last finding and the window it names, and HTML in it stays text', async () => {
    const page = await openPage();
    try {
      const alert = {
        kind: 'rule',
        state: 'firing',
        ruleId: 'slow',
        count: 3,
        findings: [
          { windowStart: WINDOW_END - 9000, message: 'first' },
          { windowStart: WINDOW_END - 8000, message: '<img src=x onerror=alert(1)>' },
        ],
        windowStart: WINDOW_END - 1000,
        windowEnd: WINDOW_END,
      };
      const resolved = { ...alert, state: 'resolved', count: 0, findings: [] };
      const iso = (ms: number): string => new Date(ms).toISOString();
      page.send('event: alert\ndata: ' + JSON.stringify(alert) + '\n\n');
      page.send('event: alert\ndata: ' + JSON.stringify(resolved) + '\n\n');
      await until(() => texts(page, 'alerts').length === 2, 'the alerts');
      expect(texts(page, 'alerts')).toEqual([
        'rule slow resolved ' + iso(WINDOW_END),
        'rule slow firing — <img src=x onerror=alert(1)> in the window starting ' +
          iso(WINDOW_END - 8000) +
          ' (+2 more)',
      ]);
      const list = page.window.document.getElementById('alerts');
      expect(list?.querySelectorAll('img').length).toBe(0);
    } finally {
      await page.window.happyDOM.close();
    }
  });
});
