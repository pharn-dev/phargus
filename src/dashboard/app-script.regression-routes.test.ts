import { afterEach, describe, expect, it } from 'vitest';
import type { CommitRegressionReport, CommitRouteReport } from '../collector/index.js';
import { APP_SCRIPT } from './ui/app-script.js';
import { renderPage } from './ui/page.js';

// CORE-1325: "Since the last commit change" also lists request time per route template.

type DomElement = {
  textContent: string | null;
  hidden: boolean;
  className: string;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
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

const OLD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const NEW = 'fa1eade47b73733d6312d5abfad33ce9e4068081';

const PROCESS_LINE =
  'eventLoop.p99: no regression — a1b2c3d 12.0 ms (40 windows) → fa1eade 12.0 ms (25 windows)';

function report(routes?: CommitRouteReport): CommitRegressionReport {
  return {
    advisory: true,
    comparisons: [
      {
        measure: 'eventLoop.p99',
        verdict: 'no-regression',
        previous: { commit: OLD, value: 12_000_000, windows: 40 },
        current: { commit: NEW, value: 12_000_000, windows: 25 },
      },
    ],
    ...(routes === undefined ? {} : { routes }),
  };
}

function compared(
  route: string,
  verdict: 'regression' | 'no-regression',
  ms: number,
): CommitRouteReport['comparisons'][number] {
  return {
    route,
    verdict,
    previous: { commit: OLD, value: 10_000_000, windows: 40 },
    current: { commit: NEW, value: ms * 1_000_000, windows: 25 },
  };
}

const open: TestWindow[] = [];

afterEach(async () => {
  for (const window of open.splice(0)) await window.happyDOM.close();
});

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('timed out waiting for ' + what);
}

/** The regression list of a page that received `reports` in turn. */
async function listAfter(...reports: CommitRegressionReport[]): Promise<DomElement> {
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
  const { document } = window;
  document.write(renderPage());
  const status = document.getElementById('status');
  const list = document.getElementById('regression');
  const alerts = document.getElementById('alerts');
  if (status === null || list === null || alerts === null) {
    throw new Error('the page is missing an element');
  }
  const script = document.createElement('script');
  script.textContent = APP_SCRIPT;
  document.body?.appendChild(script);
  await until(() => status.textContent === 'live', 'the stream to connect');
  // The alert after the reports is the sign that the page has handled them all.
  const alert = {
    ruleId: 'done',
    metric: 'eventLoop.p99',
    comparison: '>',
    threshold: 1,
    observed: 2,
    state: 'firing',
    windowEnd: 1000,
  };
  const events = [
    ...reports.map((data) => 'event: regression\ndata: ' + JSON.stringify(data)),
    'event: alert\ndata: ' + JSON.stringify(alert),
  ];
  controller?.enqueue(new TextEncoder().encode(events.join('\n\n') + '\n\n'));
  await until(() => alerts.querySelectorAll('li').length === 1, 'the reports');
  expect(document.getElementById('regression-empty')?.hidden).toBe(true);
  return list;
}

function lines(list: DomElement): [string | null, string][] {
  return Array.from(list.querySelectorAll('li'), (li) => [li.textContent, li.className]);
}

describe('dashboard request time per route', () => {
  it('lists each compared route after the process measures, then what was left out', async () => {
    const list = await listAfter(
      report({
        comparisons: [
          compared('/orders/:id', 'regression', 20),
          compared('/users/:id', 'no-regression', 10),
        ],
        notEnoughData: 3,
        dropped: 120,
      }),
    );
    expect(lines(list)).toEqual([
      [PROCESS_LINE, 'verdict-no-regression'],
      [
        'request time /orders/:id: regression — a1b2c3d 10.0 ms (40 windows) → fa1eade 20.0 ms (25 windows)',
        'verdict-regression',
      ],
      [
        'request time /users/:id: no regression — a1b2c3d 10.0 ms (40 windows) → fa1eade 10.0 ms (25 windows)',
        'verdict-no-regression',
      ],
      ['request time: not enough data for 3 routes', ''],
      ['request time: 120 requests not counted (too many routes in one window)', ''],
    ]);
  });

  it('uses the singular for one route and one request', async () => {
    const list = await listAfter(report({ comparisons: [], notEnoughData: 1, dropped: 1 }));
    expect(lines(list).map(([text]) => text)).toEqual([
      PROCESS_LINE,
      'request time: not enough data for 1 route',
      'request time: 1 request not counted (too many routes in one window)',
    ]);
  });

  it('shows a template as text, never as markup', async () => {
    const route = '/<img src=x onerror=alert(1)>/:id';
    const list = await listAfter(
      report({ comparisons: [compared(route, 'regression', 20)], notEnoughData: 0, dropped: 0 }),
    );
    expect(lines(list)[1]?.[0]).toContain(`request time ${route}: regression`);
    expect(list.querySelectorAll('img')).toHaveLength(0);
  });

  it('shows a report without routes as before, and drops the lines of the last one', async () => {
    const list = await listAfter(
      report({
        comparisons: [compared('/a', 'regression', 20)],
        notEnoughData: 1,
        dropped: 1,
      }),
      report(),
    );
    expect(lines(list)).toEqual([[PROCESS_LINE, 'verdict-no-regression']]);
  });
});
