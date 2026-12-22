import { afterEach, describe, expect, it } from 'vitest';
import type { WindowDeopts } from '../collector/index.js';
import { APP_SCRIPT } from './ui/app-script.js';
import { renderPage } from './ui/page.js';

type DomElement = {
  textContent: string | null;
  hidden: boolean;
  children: ArrayLike<DomElement>;
};

type TestWindow = {
  document: {
    write(html: string): void;
    createElement(tagName: string): DomElement;
    body: { appendChild(child: unknown): unknown } | null;
    getElementById(id: string): DomElement | null;
    querySelectorAll(selector: string): ArrayLike<DomElement>;
  };
  setTimeout: (callback: () => void, ms: number) => unknown;
  happyDOM: { close(): Promise<void> };
};

type HappyDomModule = {
  Window: new (options: { url: string; settings: Record<string, boolean> }) => TestWindow;
};

const END = 1_700_000_001_000;
const TIME = new Date(END).toISOString();

/** A window event ending at `end`, with `deopts` when given. */
function windowFrame(deopts?: WindowDeopts, end = END, count = 10): string {
  const w = {
    start: end - 1000,
    end,
    count,
    late: 0,
    eventLoop: { max: 2_000_000, p99: 1_500_000, mean: 500_000 },
    memory: { heapUsedLast: 1, heapUsedMax: 1, rssLast: 1, rssMax: 1 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0 },
    deopts,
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

type Page = {
  /** Sends one SSE frame on the open connection. */
  send: (frame: string) => void;
  /** Ends the open connection; the page's retry then runs without its delay. */
  disconnect: () => void;
  connections: () => number;
  /** The lines of each item, one item per window. */
  items: () => (string | null)[][];
  emptyHidden: () => boolean;
  document: TestWindow['document'];
};

const open: TestWindow[] = [];

afterEach(async () => {
  for (const window of open.splice(0)) await window.happyDOM.close();
});

async function openPage(): Promise<Page> {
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
  open.push(window);
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  Object.assign(window, {
    requestAnimationFrame: (): number => 0,
    setTimeout: (callback: () => void): number => {
      setImmediate(callback);
      return 0;
    },
    fetch: () =>
      Promise.resolve({
        status: 200,
        ok: true,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
          },
        }),
      }),
  });
  const document = window.document;
  document.write(renderPage());
  const list = document.getElementById('deopts');
  const empty = document.getElementById('deopts-empty');
  const status = document.getElementById('status');
  if (list === null || empty === null || status === null) {
    throw new Error('the page is missing the deopts or status element');
  }
  expect(empty.hidden).toBe(false);
  expect(empty.textContent).toBe('None seen. Start the app with node --trace-deopt to list them.');
  const script = document.createElement('script');
  script.textContent = APP_SCRIPT;
  document.body?.appendChild(script);
  await until(() => status.textContent === 'live', 'the stream to connect');
  const encoder = new TextEncoder();
  return {
    send: (frame) => controllers.at(-1)?.enqueue(encoder.encode(frame)),
    disconnect: () => controllers.at(-1)?.close(),
    connections: () => controllers.length,
    items: () =>
      Array.from(list.children, (item) => Array.from(item.children, (line) => line.textContent)),
    emptyHidden: () => empty.hidden,
    document,
  };
}

describe('dashboard deoptimizations list', () => {
  it('lists one item per window, the latest first, and what a window left out', async () => {
    const page = await openPage();
    page.send(
      windowFrame({
        count: 9,
        dropped: 2,
        functions: [
          { name: 'addNumbers', count: 3, reason: 'not a Smi' },
          { name: 'getX', count: 1, reason: 'wrong map' },
        ],
      }),
    );
    await until(() => page.items().length === 1, 'the first window');
    const first = [
      `${TIME} addNumbers — 3 deopts · not a Smi`,
      `${TIME} getX — 1 deopt · wrong map`,
      `${TIME} +5 more deopts`,
    ];
    expect(page.items()).toEqual([first]);
    expect(page.emptyHidden()).toBe(true);

    page.send(windowFrame(undefined, END + 1000));
    page.send(
      windowFrame(
        { count: 1, dropped: 0, functions: [{ name: 'sub', count: 1, reason: 'overflow' }] },
        END + 2000,
      ),
    );
    await until(() => page.items().length === 2, 'the later window');
    expect(page.items()).toEqual([
      [`${new Date(END + 2000).toISOString()} sub — 1 deopt · overflow`],
      first,
    ]);
  });

  it('lists the deopts of a window that holds no sample', async () => {
    const page = await openPage();
    page.send(
      windowFrame(
        { count: 1, dropped: 0, functions: [{ name: 'add', count: 1, reason: 'not a Smi' }] },
        END,
        0,
      ),
    );
    await until(() => page.items().length === 1, 'the window');
    expect(page.items()).toEqual([[`${TIME} add — 1 deopt · not a Smi`]]);
  });

  it('gives the time and the count of a window that lists no function', async () => {
    const page = await openPage();
    page.send(windowFrame({ count: 1, dropped: 1, functions: [] }));
    page.send(windowFrame({ count: 2, dropped: 2, functions: [] }, END + 1000));
    await until(() => page.items().length === 2, 'both windows');
    expect(page.items()).toEqual([
      [`${new Date(END + 1000).toISOString()} +2 more deopts`],
      [`${TIME} +1 more deopt`],
    ]);
    expect(page.emptyHidden()).toBe(true);
  });

  it('keeps the last 20 windows, each one whole', async () => {
    const page = await openPage();
    const names = (i: number): string[] =>
      Array.from({ length: 5 }, (_, j) => `fn${String(i)}_${String(j)}`);
    for (let i = 0; i < 25; i += 1) {
      page.send(
        windowFrame({
          count: 7,
          dropped: 1,
          functions: names(i).map((name) => ({ name, count: 1, reason: 'not a Smi' })),
        }),
      );
    }
    await until(() => page.items()[0]?.[0]?.includes('fn24_0') === true, 'the last window');
    expect(page.items()).toHaveLength(20);
    expect(page.items().at(-1)).toEqual([
      ...names(5).map((name) => `${TIME} ${name} — 1 deopt · not a Smi`),
      `${TIME} +2 more deopts`,
    ]);
  });

  it('shows markup in a function name as text', async () => {
    const page = await openPage();
    const name = '<img src=x onerror=alert(1)>';
    page.send(
      windowFrame({ count: 1, dropped: 0, functions: [{ name, count: 1, reason: '<b>r</b>' }] }),
    );
    await until(() => page.items().length === 1, 'the window');
    expect(page.items()).toEqual([[`${TIME} ${name} — 1 deopt · <b>r</b>`]]);
    expect(page.document.querySelectorAll('#deopts img, #deopts b')).toHaveLength(0);
  });

  it('clears the list when it reconnects', async () => {
    const page = await openPage();
    page.send(
      windowFrame({
        count: 1,
        dropped: 0,
        functions: [{ name: 'add', count: 1, reason: 'not a Smi' }],
      }),
    );
    await until(() => page.items().length === 1, 'the window');
    page.disconnect();
    await until(() => page.connections() === 2 && page.items().length === 0, 'the reconnect');
    expect(page.emptyHidden()).toBe(false);
  });
});
