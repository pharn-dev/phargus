import { describe, expect, it, vi } from 'vitest';
import type { AggregatedWindow } from '../collector/index.js';
import { APP_SCRIPT } from './ui/app-script.js';
import { renderPage } from './ui/page.js';
import { summarizeRange } from './ui/range-model.js';

type DomElement = {
  id: string;
  tagName: string;
  type: string;
  value: string;
  max: string;
  disabled: boolean;
  hidden: boolean;
  textContent: string | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  closest(selector: string): DomElement | null;
  appendChild(child: DomElement): unknown;
  dispatchEvent(event: object): boolean;
  getBoundingClientRect(): { left: number; width: number };
  focus(): void;
  click(): void;
};

type PointerInit = {
  pointerId: number;
  clientX: number;
  button: number;
  isPrimary: boolean;
  buttons?: number;
  ctrlKey?: boolean;
};

type TestWindow = {
  document: {
    write(html: string): void;
    createElement(tagName: string): DomElement;
    body: DomElement | null;
    activeElement: DomElement | null;
    getElementById(id: string): DomElement | null;
    querySelectorAll(selector: string): ArrayLike<DomElement>;
  };
  Event: new (type: string, init: { bubbles: boolean }) => object;
  PointerEvent: new (type: string, init: PointerInit) => object;
  happyDOM: { close(): Promise<void> };
};

type HappyDomModule = {
  Window: new (options: { url: string; settings: Record<string, boolean> }) => TestWindow;
};

type OlderReply = { status: number; windows: AggregatedWindow[] };

/** The dashboard client in happy-dom, with hand-driven streams, frames and `/windows` answers. */
type Page = {
  window: TestWindow;
  frames: (() => void)[];
  /** Streams opened so far (one per connect). */
  connects(): number;
  /** The URLs asked for older windows; each waits until `answer` settles it. */
  olderUrls: string[];
  answer(reply: OlderReply): Promise<void>;
  /** Sends the text, waits until the client read it, and draws the frame it asked for. */
  send(text: string): Promise<void>;
  /** As `send`, without drawing. */
  sendWithoutFrame(text: string): Promise<void>;
  /** Ends the current stream: the client reconnects after its backoff. */
  end(): void;
  runFrames(): void;
};

const CARDS = ['lag', 'memory', 'gc', 'backpressure'];
const MS = 1_000_000;
const MIB = 1_048_576;

/** Window `i` starts at second `i`; its figures grow with `i`. */
function makeWindow(i: number, changes: Partial<AggregatedWindow> = {}): AggregatedWindow {
  const n = i + 1;
  return {
    start: i * 1000,
    end: i * 1000 + 1000,
    count: 1,
    late: 0,
    eventLoop: { p99: n * MS, max: 2 * n * MS, mean: n },
    memory: {
      heapUsedLast: n * MIB,
      heapUsedMax: (n + 1) * MIB,
      rssLast: 2 * n * MIB,
      rssMax: (2 * n + 1) * MIB,
    },
    gc: { count: n, totalPause: n * MS, maxPause: n * MS },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
    dropped: { samples: 0, spans: 0 },
    ...changes,
  };
}

function range(from: number, to: number): AggregatedWindow[] {
  return Array.from({ length: to - from }, (_, k) => makeWindow(from + k));
}

function frame(event: string, data: unknown): string {
  return 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
}

function windowFrames(windows: readonly AggregatedWindow[]): string {
  return windows.map((w) => frame('window', w)).join('');
}

async function turns(count = 20): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Polls on real time: the client's reconnect waits out a timer. */
async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for ' + what);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function openPage(html: string = renderPage()): Promise<Page> {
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
  const frames: (() => void)[] = [];
  const olderUrls: string[] = [];
  const pending: ((reply: OlderReply) => void)[] = [];
  let connects = 0;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  Object.assign(window, {
    requestAnimationFrame(callback: () => void): number {
      frames.push(callback);
      return frames.length;
    },
    fetch: (url: string, init: { signal?: AbortSignal }) => {
      if (new URL(url).pathname === '/windows') {
        olderUrls.push(url);
        return new Promise((resolve, reject) => {
          // As in a browser; an answer after this changes nothing, the promise is settled.
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
          pending.push(({ status, windows }) => {
            resolve({
              status,
              ok: status === 200,
              json: () => Promise.resolve(JSON.parse(JSON.stringify({ windows }))),
            });
          });
        });
      }
      connects += 1;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      return Promise.resolve({ status: 200, ok: true, body });
    },
  });

  const document = window.document;
  document.write(html);
  const script = document.createElement('script');
  script.textContent = APP_SCRIPT;
  document.body?.appendChild(script);
  await waitFor(
    () => document.getElementById('status')?.textContent === 'live',
    'the stream to connect',
  );
  // One CSS pixel per x unit: with 10 windows, window i is drawn at clientX = 290 + i.
  for (const svg of Array.from(document.querySelectorAll('svg.trend'))) {
    svg.getBoundingClientRect = () => ({ left: 0, width: 299 });
  }

  const encoder = new TextEncoder();
  const page: Page = {
    window,
    frames,
    connects: () => connects,
    olderUrls,
    async answer(reply) {
      const settle = pending.shift();
      if (settle === undefined) {
        throw new Error('no request for older windows is waiting');
      }
      settle(reply);
      await turns();
    },
    async sendWithoutFrame(text) {
      controller?.enqueue(encoder.encode(text));
      await turns();
    },
    async send(text) {
      await page.sendWithoutFrame(text);
      page.runFrames();
    },
    end() {
      controller?.close();
    },
    runFrames() {
      for (const callback of frames.splice(0)) {
        callback();
      }
    },
  };
  page.runFrames();
  return page;
}

async function withPage(run: (page: Page) => Promise<void>, html?: string): Promise<void> {
  const page = await openPage(html);
  try {
    await run(page);
  } finally {
    await page.window.happyDOM.close();
  }
}

function el(page: Page, id: string): DomElement {
  const found = page.window.document.getElementById(id);
  if (found === null) {
    throw new Error('no #' + id);
  }
  return found;
}

function text(page: Page, id: string): string {
  return el(page, id).textContent ?? '';
}

function card(page: Page, id: string): DomElement {
  const section = el(page, id).closest('section');
  if (section === null) {
    throw new Error('no card for #' + id);
  }
  return section;
}

function svgOf(page: Page, id: string): DomElement {
  const svg = card(page, id).querySelector('svg.trend');
  if (svg === null) {
    throw new Error('no sparkline for #' + id);
  }
  return svg;
}

function pointCount(page: Page, id: string): number {
  const points = svgOf(page, id).querySelector('polyline')?.getAttribute('points') ?? '';
  return points === '' ? 0 : points.split(' ').length;
}

function windowEnds(page: Page): (string | null)[] {
  return Array.from(page.window.document.querySelectorAll('.window-end')).map((p) => p.textContent);
}

function figures(page: Page): string[] {
  return [...CARDS.map((id) => text(page, id)), ...windowEnds(page).map(String)];
}

/** The range the handles show. */
function handles(page: Page): [number, number] {
  return [Number(el(page, 'range-from').value), Number(el(page, 'range-to').value)];
}

function highlights(page: Page): [string | null, string | null][] {
  return Array.from(page.window.document.querySelectorAll('.trend-range')).map((rect) => [
    rect.getAttribute('x'),
    rect.getAttribute('width'),
  ]);
}

function pointer(
  page: Page,
  id: string,
  type: string,
  clientX: number,
  button = 0,
  more: Partial<PointerInit> = {},
): void {
  const buttons = type === 'up' || type === 'cancel' ? 0 : 1;
  const init = { pointerId: 1, clientX, button, isPrimary: true, buttons, ...more };
  svgOf(page, id).dispatchEvent(new page.window.PointerEvent('pointer' + type, init));
}

/** Moves over 3 px away first, so it is a drag and not a click however near it ends. */
function drag(page: Page, id: string, fromX: number, toX: number): void {
  pointer(page, id, 'down', fromX);
  pointer(page, id, 'move', fromX + 4);
  pointer(page, id, 'move', toX);
  pointer(page, id, 'up', toX);
}

/** What the browser does for an arrow key on a range input: the value changes, then `input` fires. */
function setHandle(page: Page, id: 'range-from' | 'range-to', value: number): void {
  el(page, id).value = String(value);
  el(page, id).dispatchEvent(new page.window.Event('input', { bubbles: true }));
}

const iso = (ms: number): string => new Date(ms).toISOString();

describe('dashboard time range — picking on a sparkline', () => {
  it('a drag shows the figures of the picked windows on every card', () =>
    withPage(async (page) => {
      const windows = range(0, 10);
      // A spike inside the range, and a bigger one outside it that must not count.
      windows[3] = makeWindow(3, {
        eventLoop: { p99: 80 * MS, max: 90 * MS, mean: 1 },
        gc: { count: 7, totalPause: 30 * MS, maxPause: 20 * MS },
        backpressure: {
          events: 4,
          totalStall: 40 * MS,
          maxStall: 15 * MS,
          hotspots: [
            { site: 'a.js:1', events: 3, totalStall: 30 * MS, maxStall: 15 * MS },
            { site: 'b.js:2', events: 1, totalStall: 10 * MS, maxStall: 10 * MS },
          ],
        },
      });
      windows[4] = makeWindow(4, {
        memory: {
          heapUsedLast: MIB,
          heapUsedMax: 500 * MIB,
          rssLast: MIB,
          rssMax: 600 * MIB,
        },
        backpressure: {
          events: 2,
          totalStall: 25 * MS,
          maxStall: 25 * MS,
          hotspots: [{ site: 'b.js:2', events: 2, totalStall: 25 * MS, maxStall: 25 * MS }],
        },
      });
      windows[8] = makeWindow(8, {
        eventLoop: { p99: 900 * MS, max: 950 * MS, mean: 1 },
        gc: { count: 99, totalPause: 900 * MS, maxPause: 900 * MS },
      });
      await page.send(windowFrames(windows));

      drag(page, 'lag', 292, 295);

      expect(text(page, 'lag')).toBe('p99 80.0 ms · max 90.0 ms');
      expect(text(page, 'memory')).toBe('peak heap 500.0 MiB · peak rss 600.0 MiB');
      // Counts 3 + 7 + 5 + 6, pauses 3 + 30 + 5 + 6.
      expect(text(page, 'gc')).toBe('21 collections · 44.0 ms total pause · 20.0 ms max');
      expect(text(page, 'backpressure')).toBe('6 stalls · 65.0 ms total · 25.0 ms max');
      expect(
        Array.from(el(page, 'hotspots').querySelectorAll('li')).map((li) => li.textContent),
      ).toEqual([
        'b.js:2 — 3 stalls · 35.0 ms total · 25.0 ms max',
        'a.js:1 — 3 stalls · 30.0 ms total · 15.0 ms max',
      ]);
      expect(windowEnds(page)).toEqual(
        Array(4).fill('4 windows, ' + iso(2000) + ' to ' + iso(6000)),
      );
      expect(handles(page)).toEqual([2, 5]);
      expect(highlights(page)).toEqual(Array(4).fill(['291.5', '4']));
      expect(text(page, 'range-text')).toBe(
        '4 of 10 windows picked. Live updates continue; the latest window ended ' +
          iso(10_000) +
          '.',
      );
      expect(page.window.document.querySelectorAll('[style]').length).toBe(0);
      for (const id of CARDS) {
        expect(card(page, id).textContent, id).not.toMatch(/NaN|undefined/);
      }
    }));

  it('works on each sparkline and backwards, before the pointer is released', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 10)));
      for (const id of CARDS) {
        pointer(page, id, 'down', 296);
        pointer(page, id, 'move', 291);
        expect(handles(page), id).toEqual([1, 6]);
        expect(windowEnds(page)[0], id).toContain('6 windows, ');
        pointer(page, id, 'up', 291);
        expect(handles(page), id).toEqual([1, 6]);
        el(page, 'range-reset').click();
        page.runFrames();
        expect(handles(page), id).toEqual([0, 9]);
      }
    }));

  it('a click picks one window, and a drag past the edges stops at the first and last', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 10)));
      pointer(page, 'gc', 'down', 294);
      expect(windowEnds(page)[0], 'before the release').toContain('window ending');
      pointer(page, 'gc', 'up', 294);
      expect(handles(page)).toEqual([4, 4]);
      expect(windowEnds(page)[0]).toBe('1 window, ' + iso(4000) + ' to ' + iso(5000));
      expect(highlights(page)[0]).toEqual(['293.5', '1']);

      drag(page, 'gc', 10, 900);
      expect(handles(page)).toEqual([0, 9]);
    }));

  it('ignores other buttons, other pointers, a cancelled press and a page without windows', () =>
    withPage(async (page) => {
      drag(page, 'lag', 100, 200);
      expect(text(page, 'range-text'), 'no windows yet').toMatch(/^Live:/);

      await page.send(windowFrames(range(0, 10)));
      const live = figures(page);
      pointer(page, 'lag', 'down', 292, 2);
      pointer(page, 'lag', 'move', 297, 2);
      pointer(page, 'lag', 'up', 297, 2);
      expect(figures(page), 'right button').toEqual(live);

      pointer(page, 'lag', 'down', 292);
      pointer(page, 'lag', 'move', 294);
      expect(figures(page), 'a move of 2 px').toEqual(live);
      svgOf(page, 'lag').dispatchEvent(
        new page.window.PointerEvent('pointermove', {
          pointerId: 2,
          clientX: 299,
          button: 0,
          isPrimary: false,
        }),
      );
      expect(figures(page), 'another pointer').toEqual(live);
      pointer(page, 'lag', 'cancel', 294);
      pointer(page, 'lag', 'move', 299);
      pointer(page, 'lag', 'up', 299);
      expect(figures(page), 'after the cancel').toEqual(live);
      expect(text(page, 'range-text')).toMatch(/^Live:/);
    }));

  it('a press that is not a drag picks exactly the pressed window', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 10)));
      for (const offset of [2, -2, 3]) {
        pointer(page, 'lag', 'down', 294);
        pointer(page, 'lag', 'move', 294 + offset);
        pointer(page, 'lag', 'up', 294 + offset);
        expect(handles(page), String(offset)).toEqual([4, 4]);
      }
    }));

  it('a release over 3 px away is a drag even without a move', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 10)));
      pointer(page, 'lag', 'down', 292);
      pointer(page, 'lag', 'up', 296);
      expect(handles(page)).toEqual([2, 6]);
    }));

  it.each([
    [10, 4],
    [300, 100],
  ])(
    'a live window between press and release does not change the pick (%i windows)',
    (count, pressed) =>
      withPage(async (page) => {
        await page.send(windowFrames(range(0, count)));
        const x = 300 - count + pressed;
        pointer(page, 'lag', 'down', x);
        await page.send(windowFrames([makeWindow(count)]));
        pointer(page, 'lag', 'up', x);
        expect(windowEnds(page)[0]).toBe(
          '1 window, ' + iso(pressed * 1000) + ' to ' + iso(pressed * 1000 + 1000),
        );
      }),
  );

  it('a click on the oldest window picks nothing when a live window pushed it out first', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 300)));
      pointer(page, 'lag', 'down', 0);
      await page.send(windowFrames([makeWindow(300)]));
      pointer(page, 'lag', 'up', 0);
      expect(text(page, 'range-text')).toMatch(/^Live:/);
    }));

  it('a cancel after a move restores what was shown before the press', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 10)));
      const live = figures(page);
      pointer(page, 'lag', 'down', 292);
      pointer(page, 'lag', 'move', 297);
      expect(figures(page)).not.toEqual(live);
      pointer(page, 'lag', 'cancel', 0);
      page.runFrames();
      expect(figures(page)).toEqual(live);
      expect(text(page, 'range-text')).toMatch(/^Live:/);

      drag(page, 'lag', 292, 295);
      const picked = figures(page);
      pointer(page, 'lag', 'down', 298);
      pointer(page, 'lag', 'move', 291);
      expect(handles(page)).toEqual([1, 8]);
      pointer(page, 'lag', 'cancel', 0);
      expect(handles(page)).toEqual([2, 5]);
      expect(figures(page)).toEqual(picked);
    }));

  it('a Ctrl press and a lost release do not pick', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 10)));
      const live = figures(page);
      for (const type of ['down', 'move', 'up']) {
        pointer(page, 'lag', type, type === 'down' ? 292 : 297, 0, { ctrlKey: true });
      }
      expect(figures(page), 'Ctrl press').toEqual(live);

      pointer(page, 'lag', 'down', 292);
      pointer(page, 'lag', 'move', 297);
      pointer(page, 'lag', 'move', 295);
      pointer(page, 'lag', 'move', 299, 0, { buttons: 0 });
      pointer(page, 'lag', 'move', 290);
      expect(handles(page), 'lost release').toEqual([2, 5]);
    }));

  it('sums the GC counts by kind of the windows that carry them, and hides them when none does', () =>
    withPage(async (page) => {
      const windows = range(0, 10).map((w, i) =>
        i < 3
          ? w
          : { ...w, gc: { ...w.gc, kinds: { minor: i, major: 1, incremental: 0, weakcb: 2 } } },
      );
      await page.send(windowFrames(windows));
      const kinds = el(page, 'gc-kinds');

      drag(page, 'lag', 292, 295);
      expect(kinds.hidden).toBe(false);
      expect(kinds.textContent).toBe('12 minor · 3 major · 0 incremental · 6 weakcb');
      drag(page, 'lag', 290, 292);
      expect(kinds.hidden, 'no window carries them').toBe(true);

      el(page, 'range-reset').click();
      expect(kinds.hidden).toBe(false);
      expect(kinds.textContent).toBe('9 minor · 1 major · 0 incremental · 2 weakcb');
    }));

  it('the range starts at the pressed window when a live window shifts a full page first', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 300)));
      pointer(page, 'lag', 'down', 100);
      await page.send(windowFrames([makeWindow(300)]));
      pointer(page, 'lag', 'move', 110);
      // Window 100 is now drawn at x = 99; the pointer is over window 111.
      expect(windowEnds(page)[0]).toBe('12 windows, ' + iso(100_000) + ' to ' + iso(112_000));
      expect(handles(page)).toEqual([99, 110]);
    }));
});

describe('dashboard time range — live updates while a range is picked', () => {
  it('keeps the picked figures, updates the rest of the page, and resumes on reset', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 10)));
      drag(page, 'lag', 292, 295);
      const picked = figures(page);

      const failing = makeWindow(11, {
        commit: 'abcdef1234567',
        errors: {
          count: 1,
          items: [
            {
              timestamp: 11_500,
              origin: 'uncaught',
              class: 'TypeError',
              frames: [],
              signature: 'sig',
            },
          ],
        },
      });
      await page.send(
        windowFrames([makeWindow(10), failing]) +
          frame('alert', {
            ruleId: 'lag',
            state: 'firing',
            metric: 'eventLoop.p99',
            comparison: '>',
            threshold: 1,
            observed: 2,
            windowEnd: 12_000,
          }),
      );

      expect(figures(page)).toEqual(picked);
      expect(pointCount(page, 'lag')).toBe(10);
      expect(handles(page)).toEqual([2, 5]);
      expect(text(page, 'status')).toBe('live');
      expect(text(page, 'commit')).toBe('commit abcdef1');
      expect(el(page, 'alerts').querySelectorAll('li').length).toBe(1);
      expect(text(page, 'errors')).toContain('TypeError');
      expect(text(page, 'range-text')).toContain('the latest window ended ' + iso(12_000));

      el(page, 'range-reset').click();
      expect(text(page, 'lag')).toBe('p99 12.0 ms · max 24.0 ms');
      expect(text(page, 'memory')).toBe('heap 12.0 MiB · rss 24.0 MiB');
      expect(windowEnds(page)).toEqual(Array(4).fill('window ending ' + iso(12_000)));
      page.runFrames();
      expect(pointCount(page, 'lag')).toBe(12);
      expect(highlights(page).map(([, width]) => width)).toEqual(['0', '0', '0', '0']);
      expect(text(page, 'range-text')).toMatch(/^Live:/);

      await page.send(windowFrames([makeWindow(12)]));
      expect(text(page, 'lag')).toBe('p99 13.0 ms · max 26.0 ms');
      expect(pointCount(page, 'lag')).toBe(13);
    }));

  it('lists the deopts of live windows, whatever range is picked and older windows hold', () =>
    withPage(async (page) => {
      const deopting = (i: number, name: string): AggregatedWindow =>
        makeWindow(i, {
          deopts: { count: 1, dropped: 0, functions: [{ name, count: 1, reason: 'not a Smi' }] },
        });
      const items = (): (string | null)[] =>
        Array.from(el(page, 'deopts').querySelectorAll('li')).map((li) => li.textContent);
      const line = (i: number, name: string): string =>
        `${iso(i * 1000 + 1000)} ${name} — 1 deopt · not a Smi`;

      await page.send(windowFrames([deopting(10, 'before'), ...range(11, 20)]));
      drag(page, 'lag', 292, 295);
      const picked = figures(page);
      expect(items()).toEqual([line(10, 'before')]);

      await page.send(windowFrames([deopting(20, 'during')]));
      expect(figures(page)).toEqual(picked);
      expect(items()).toEqual([line(20, 'during'), line(10, 'before')]);

      el(page, 'load-older').click();
      await page.answer({ status: 200, windows: [deopting(9, 'older')] });
      expect(text(page, 'load-older-status')).toBe('Loaded 1 older window');
      expect(figures(page)).toEqual(picked);
      expect(items()).toHaveLength(2);

      el(page, 'range-reset').click();
      expect(text(page, 'lag')).toBe('p99 21.0 ms · max 42.0 ms');
      expect(items()).toEqual([line(20, 'during'), line(10, 'before')]);
    }, renderPage(true)));

  it('keeps the range when every window it holds has left the live buffer', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 300)));
      drag(page, 'memory', 10, 20);
      const picked = figures(page);
      await page.send(windowFrames(range(300, 600)));
      expect(figures(page)).toEqual(picked);
      expect(handles(page)).toEqual([10, 20]);
      // Picking again still reads the windows on screen.
      drag(page, 'memory', 11, 20);
      expect(windowEnds(page)[0]).toBe('10 windows, ' + iso(11_000) + ' to ' + iso(21_000));
    }));

  it(
    'keeps the range across a reconnect; reset then shows the new replay',
    () =>
      withPage(async (page) => {
        await page.send(windowFrames(range(0, 10)));
        drag(page, 'lag', 292, 295);
        const picked = figures(page);
        page.end();
        await waitFor(() => page.connects() === 2, 'the reconnect');
        await turns();
        page.runFrames();
        expect(figures(page), 'before the replay').toEqual(picked);
        await page.send(windowFrames(range(50, 55)));
        expect(figures(page), 'after the replay').toEqual(picked);

        el(page, 'range-reset').click();
        page.runFrames();
        expect(text(page, 'lag')).toBe('p99 55.0 ms · max 110.0 ms');
        expect(pointCount(page, 'lag')).toBe(5);
        expect(handles(page)).toEqual([0, 4]);
      }),
    30_000,
  );

  it(
    'a reconnect that empties the page in the middle of a press picks nothing',
    () =>
      withPage(async (page) => {
        await page.send(windowFrames(range(0, 10)));
        pointer(page, 'lag', 'down', 292);
        page.end();
        await waitFor(() => page.connects() === 2, 'the reconnect');
        await turns();
        page.runFrames();
        pointer(page, 'lag', 'move', 299);
        pointer(page, 'lag', 'up', 299);
        expect(text(page, 'range-text')).toMatch(/^Live:/);
        expect(text(page, 'status')).toBe('live');
        await page.send(windowFrames(range(50, 55)));
        expect(text(page, 'lag'), 'still live').toBe('p99 55.0 ms · max 110.0 ms');
      }),
    30_000,
  );
});

describe('dashboard time range — keyboard', () => {
  it('both handles are native, labelled, focusable range inputs', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(0, 10)));
      for (const [id, label] of [
        ['range-from', 'From'],
        ['range-to', 'To'],
      ] as const) {
        const handle = el(page, id);
        expect(handle.tagName, id).toBe('INPUT');
        expect(handle.type, id).toBe('range');
        expect(handle.getAttribute('step'), id).toBe('1');
        expect(handle.max, id).toBe('9');
        expect(handle.disabled, id).toBe(false);
        expect(handle.hasAttribute('tabindex'), id).toBe(false);
        expect(handle.closest('[hidden]'), id).toBeNull();
        const labels = page.window.document.querySelectorAll('label[for="' + id + '"]');
        expect(Array.from(labels).map((l) => l.textContent)).toEqual([label]);
        handle.focus();
        expect(page.window.document.activeElement?.id).toBe(id);
      }
      expect(el(page, 'range-from').getAttribute('aria-valuetext')).toBe('oldest window');
      expect(el(page, 'range-to').getAttribute('aria-valuetext')).toBe('latest window');
    }));

  it('a step picks a range, a crossing handle pushes the other, and reset keeps the focus', () =>
    withPage(async (page) => {
      setHandle(page, 'range-from', 0);
      expect(text(page, 'range-text'), 'no windows yet').toMatch(/^Live:/);

      await page.send(windowFrames(range(0, 10)));
      setHandle(page, 'range-from', 1);
      expect(handles(page)).toEqual([1, 9]);
      expect(windowEnds(page)).toEqual(
        Array(4).fill('9 windows, ' + iso(1000) + ' to ' + iso(10_000)),
      );
      expect(text(page, 'lag')).toBe('p99 10.0 ms · max 20.0 ms');
      expect(el(page, 'range-from').getAttribute('aria-valuetext')).toBe(iso(1000));
      expect(el(page, 'range-to').getAttribute('aria-valuetext')).toBe(iso(10_000));

      setHandle(page, 'range-to', 4);
      expect(handles(page)).toEqual([1, 4]);
      expect(text(page, 'lag')).toBe('p99 5.0 ms · max 10.0 ms');
      setHandle(page, 'range-from', 6);
      expect(handles(page), 'from pushes to').toEqual([6, 6]);
      setHandle(page, 'range-to', 3);
      expect(handles(page), 'to pushes from').toEqual([3, 3]);

      const reset = el(page, 'range-reset');
      expect(reset.tagName).toBe('BUTTON');
      reset.focus();
      reset.click();
      page.runFrames();
      expect(text(page, 'range-text')).toMatch(/^Live:/);
      expect(page.window.document.activeElement?.id).toBe('range-reset');
      expect(reset.disabled || reset.hidden).toBe(false);

      page.frames.length = 0;
      reset.click();
      expect(page.frames.length, 'a reset while live does nothing').toBe(0);
    }));
});

describe('dashboard time range — older windows', () => {
  const HTML = renderPage(true);

  it('is offered only when the server persists windows', () => {
    expect(renderPage()).not.toContain('load-older');
    expect(HTML).toContain('<button type="button" id="load-older">');
  });

  it('prepends the answer and keeps the same windows picked', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(300, 600)));
      drag(page, 'lag', 10, 20);
      const picked = figures(page);
      const load = el(page, 'load-older');
      load.click();
      load.click();
      expect(page.olderUrls).toEqual(['http://dashboard.test/windows?before=300000']);
      expect(text(page, 'load-older-status')).toBe('Loading older windows');

      await page.answer({ status: 200, windows: range(0, 300) });
      expect(text(page, 'load-older-status')).toBe('Loaded 300 older windows');
      expect(figures(page)).toEqual(picked);
      expect(handles(page)).toEqual([310, 320]);
      expect(el(page, 'range-from').max).toBe('599');
      expect(pointCount(page, 'lag')).toBe(600);
      expect(svgOf(page, 'lag').getAttribute('viewBox')).toBe('0 0 599 40');
      expect(highlights(page)[0]).toEqual(['309.5', '11']);

      setHandle(page, 'range-from', 0);
      expect(windowEnds(page)[0]).toBe('321 windows, ' + iso(0) + ' to ' + iso(321_000));

      load.click();
      expect(page.olderUrls[1]).toBe('http://dashboard.test/windows?before=0');
      await page.answer({ status: 200, windows: [] });
      expect(text(page, 'load-older-status')).toBe('No older windows are kept');
      expect(handles(page)).toEqual([0, 320]);

      el(page, 'range-reset').click();
      page.runFrames();
      expect(text(page, 'load-older-status')).toBe('');
      expect(svgOf(page, 'lag').getAttribute('viewBox')).toBe('0 0 299 40');
      expect(pointCount(page, 'lag')).toBe(300);
    }, HTML));

  it('while live it picks everything first and asks below the smallest start', () =>
    withPage(async (page) => {
      el(page, 'load-older').click();
      expect(page.olderUrls, 'nothing on the page yet').toEqual([]);

      // The monitored clock stepped back: the smallest start is not the first one.
      await page.send(windowFrames([makeWindow(20), makeWindow(12), makeWindow(13)]));
      el(page, 'load-older').click();
      expect(page.olderUrls).toEqual(['http://dashboard.test/windows?before=12000']);
      expect(handles(page)).toEqual([0, 2]);
      expect(windowEnds(page)[0]).toBe('3 windows, ' + iso(12_000) + ' to ' + iso(21_000));
      await page.answer({ status: 200, windows: [makeWindow(9), makeWindow(11)] });
      expect(text(page, 'load-older-status')).toBe('Loaded 2 older windows');
      expect(pointCount(page, 'lag')).toBe(5);
      expect(handles(page)).toEqual([2, 4]);
    }, HTML));

  it('ignores an answer that arrives after a reset', () =>
    withPage(async (page) => {
      await page.send(windowFrames(range(10, 20)));
      el(page, 'load-older').click();
      el(page, 'range-reset').click();
      page.runFrames();
      await page.answer({ status: 200, windows: range(0, 10) });
      expect(text(page, 'load-older-status')).toBe('');
      expect(text(page, 'range-text')).toMatch(/^Live:/);
      expect(pointCount(page, 'lag')).toBe(10);

      // Picked again on a later view: that answer is not for it either.
      el(page, 'load-older').click();
      expect(page.olderUrls.length, 'the button works again').toBe(2);
      el(page, 'range-reset').click();
      page.runFrames();
      setHandle(page, 'range-from', 3);
      await page.answer({ status: 200, windows: range(0, 10) });
      expect(handles(page)).toEqual([3, 9]);
      expect(pointCount(page, 'lag')).toBe(10);
    }, HTML));

  it('a reset aborts the request and the next click asks again', () =>
    withPage(async (page) => {
      const logged = vi.fn();
      Object.assign(page.window, { console: { error: logged } });
      await page.send(windowFrames(range(10, 20)));
      el(page, 'load-older').click();
      el(page, 'range-reset').click();
      page.runFrames();
      el(page, 'load-older').click();
      expect(page.olderUrls.length).toBe(2);

      await page.answer({ status: 200, windows: range(0, 10) });
      expect(text(page, 'load-older-status')).toBe('Loading older windows');
      expect(pointCount(page, 'lag')).toBe(10);
      el(page, 'load-older').click();
      expect(page.olderUrls.length, 'the second request still runs').toBe(2);
      await page.answer({ status: 200, windows: range(5, 10) });
      expect(text(page, 'load-older-status')).toBe('Loaded 5 older windows');
      expect(pointCount(page, 'lag')).toBe(15);
      expect(logged).not.toHaveBeenCalled();
    }, HTML));

  it('says why a load failed, keeps the range, and can try again', () =>
    withPage(async (page) => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      Object.assign(page.window, { console: { error: logged } });
      try {
        await page.send(windowFrames(range(10, 20)));
        drag(page, 'lag', 292, 295);
        const picked = figures(page);
        el(page, 'load-older').click();
        await page.answer({ status: 503, windows: [] });
        expect(text(page, 'load-older-status')).toBe('Could not load older windows: HTTP 503');
        expect(logged).toHaveBeenCalled();
        expect(figures(page)).toEqual(picked);
        expect(handles(page)).toEqual([2, 5]);
        el(page, 'load-older').click();
        await page.answer({ status: 200, windows: [makeWindow(9)] });
        expect(text(page, 'load-older-status')).toBe('Loaded 1 older window');
        expect(handles(page)).toEqual([3, 6]);
      } finally {
        logged.mockRestore();
      }
    }, HTML));
});

describe('summarizeRange', () => {
  it('is the function the page embeds, and its text fits the script template', () => {
    expect(APP_SCRIPT).toContain('var summarizeRange = ' + summarizeRange.toString() + ';');
    expect(summarizeRange.toString()).not.toMatch(/`|\$\{/);
  });

  it('takes maxima, sums and the last memory figures, and keeps the top 5 merged sites', () => {
    const spot = (site: string, events: number, totalStall: number, maxStall: number) => ({
      site,
      events,
      totalStall,
      maxStall,
    });
    const windows = [
      makeWindow(0, {
        backpressure: {
          events: 9,
          totalStall: 100,
          maxStall: 40,
          hotspots: [spot('a', 1, 50, 40), spot('b', 2, 30, 20), spot('c', 1, 20, 20)],
        },
      }),
      makeWindow(1, {
        backpressure: {
          events: 8,
          totalStall: 90,
          maxStall: 30,
          hotspots: [
            spot('b', 3, 30, 30),
            spot('d', 5, 20, 5),
            spot('e', 1, 10, 10),
            spot('f', 1, 5, 5),
          ],
        },
      }),
    ];
    const before = JSON.stringify(windows);
    expect(summarizeRange(windows)).toEqual({
      windows: 2,
      start: 0,
      end: 2000,
      eventLoop: { max: 4 * MS, p99: 2 * MS },
      memory: { heapUsedLast: 2 * MIB, heapUsedMax: 3 * MIB, rssLast: 4 * MIB, rssMax: 5 * MIB },
      gc: { count: 3, totalPause: 3 * MS, maxPause: 2 * MS },
      backpressure: {
        events: 17,
        totalStall: 190,
        maxStall: 40,
        hotspots: [
          spot('b', 5, 60, 30),
          spot('a', 1, 50, 40),
          spot('d', 5, 20, 5),
          spot('c', 1, 20, 20),
          spot('e', 1, 10, 10),
        ],
      },
    });
    expect(JSON.stringify(windows)).toBe(before);
    expect(() => summarizeRange([])).toThrow(RangeError);
  });

  it('sums the GC kinds of the windows that carry them, and leaves them out when none does', () => {
    const withKinds = (i: number): AggregatedWindow =>
      makeWindow(i, {
        gc: {
          count: 9,
          totalPause: 1,
          maxPause: 1,
          kinds: { minor: i, major: 1, incremental: 2, weakcb: 3 },
        },
      });
    const windows = [withKinds(1), makeWindow(2), withKinds(3)];
    const before = JSON.stringify(windows);
    expect(summarizeRange(windows).gc.kinds).toEqual({
      minor: 4,
      major: 2,
      incremental: 4,
      weakcb: 6,
    });
    expect(JSON.stringify(windows)).toBe(before);
    expect('kinds' in summarizeRange([makeWindow(0)]).gc).toBe(false);
  });

  it('spans the smallest start to the largest end when the monitored clock stepped back', () => {
    const summary = summarizeRange([makeWindow(20), makeWindow(12), makeWindow(13)]);
    expect(summary).toMatchObject({ windows: 3, start: 12_000, end: 21_000 });
    expect(summary.memory.heapUsedLast).toBe(14 * MIB);
  });
});
