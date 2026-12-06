import { describe, expect, it } from 'vitest';
import { APP_SCRIPT } from './ui/app-script.js';
import { renderPage } from './ui/page.js';
import { buildCommitMarks } from './ui/sparkline-model.js';

// CORE-529: the dashboard marks a commit change on its time axis (the sparklines) and shows the
// collector's advisory comparison of the running commit with the previous one.

type DomElement = {
  textContent: string | null;
  hidden: boolean;
  className: string;
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
};

type TestWindow = {
  document: {
    write(html: string): void;
    createElement(tagName: string): DomElement & { textContent: string | null };
    body: { appendChild(child: unknown): unknown } | null;
    getElementById(id: string): DomElement | null;
    querySelectorAll(selector: string): ArrayLike<DomElement>;
  };
  happyDOM: { close(): Promise<void> };
};

type HappyDomModule = {
  Window: new (options: { url: string; settings: Record<string, boolean> }) => TestWindow;
};

const OLD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const NEW = 'fa1eade47b73733d6312d5abfad33ce9e4068081';
const MAX_WINDOWS = 300;

function windowFrame(i: number, commit?: string): string {
  const w = {
    start: i * 1000,
    end: i * 1000 + 1000,
    count: 1,
    late: 0,
    eventLoop: { max: 2_000_000, p99: 1_500_000, mean: 500_000 },
    memory: { heapUsedLast: 1, heapUsedMax: 1, rssLast: 1, rssMax: 1 },
    gc: { count: 1, totalPause: 1, maxPause: 1 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0 },
    ...(commit === undefined ? {} : { commit }),
  };
  return 'event: window\ndata: ' + JSON.stringify(w) + '\n\n';
}

const REPORT = {
  advisory: true,
  comparisons: [
    {
      measure: 'eventLoop.p99',
      verdict: 'regression',
      previous: { commit: OLD, value: 12_000_000, windows: 40 },
      current: { commit: NEW, value: 30_000_000, windows: 25 },
    },
    {
      measure: 'heapAfterGc',
      verdict: 'not-enough-data',
      previous: { commit: OLD, value: 83_886_080, windows: 40 },
      current: { commit: NEW, value: 0, windows: 0 },
    },
  ],
};

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('timed out waiting for ' + what);
}

describe('buildCommitMarks', () => {
  it('marks each window whose commit differs from the last one named, right-aligned', () => {
    expect(buildCommitMarks([OLD, OLD, NEW, NEW], 10)).toEqual([8]);
    expect(buildCommitMarks([OLD, undefined, NEW, OLD], 4)).toEqual([2, 3]);
    expect(buildCommitMarks([undefined, OLD, undefined, OLD], 4)).toEqual([]);
    expect(buildCommitMarks([], 4)).toEqual([]);
  });
});

describe('dashboard commit change', () => {
  it('draws a mark on every trend where the commit changes, and lists the advisory comparison', async () => {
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
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    Object.assign(window, {
      requestAnimationFrame: (callback: () => void): number => frames.push(callback),
      fetch: () => Promise.resolve({ status: 200, ok: true, body }),
    });
    try {
      const document = window.document;
      document.write(renderPage());
      const status = document.getElementById('status');
      const list = document.getElementById('regression');
      const empty = document.getElementById('regression-empty');
      if (status === null || list === null || empty === null) {
        throw new Error('the page is missing an element');
      }
      expect(empty.hidden).toBe(false);
      const script = document.createElement('script');
      script.textContent = APP_SCRIPT;
      document.body?.appendChild(script);
      await until(() => status.textContent === 'live', 'the stream to connect');

      const encoder = new TextEncoder();
      let text = '';
      for (let i = 0; i < 3; i += 1) text += windowFrame(i, OLD);
      for (let i = 3; i < 5; i += 1) text += windowFrame(i, NEW);
      text += 'event: regression\ndata: ' + JSON.stringify(REPORT) + '\n\n';
      controller?.enqueue(encoder.encode(text));
      await until(() => list.querySelectorAll('li').length === 2, 'the comparison');
      for (const callback of frames.splice(0)) callback();

      const marks = Array.from(document.querySelectorAll('svg.trend line.trend-commit'));
      expect(marks).toHaveLength(4);
      for (const mark of marks) {
        // Five windows right-aligned in MAX_WINDOWS slots; the fourth starts the new commit.
        expect(mark.getAttribute('x1')).toBe(String(MAX_WINDOWS - 5 + 3));
      }

      const items = Array.from(list.querySelectorAll('li'));
      expect(items[0]?.textContent).toBe(
        'eventLoop.p99: regression — a1b2c3d 12.0 ms (40 windows) → fa1eade 30.0 ms (25 windows)',
      );
      expect(items[0]?.className).toBe('verdict-regression');
      expect(items[1]?.textContent).toBe(
        'heapAfterGc: not enough data — a1b2c3d 80.0 MiB (40 windows) → fa1eade – (0 windows)',
      );
      expect(empty.hidden).toBe(true);
      controller?.close();
    } finally {
      await window.happyDOM.close();
    }
  });
});
