/* global document, window -- inside the browser page */
// Records the dashboard for the README: starts the example app piped into `pharn-node-diagnostics serve`, sends it
// requests, and takes screenshots of the real dashboard.
//
//   npm run build
//   node docs/assets/demo/record.mjs docs/assets/dashboard.gif
//
// It needs ffmpeg and Playwright with Chromium. Neither is a dependency of this repository: install them elsewhere and
// point NODE_PATH at that node_modules directory. Only the captions, the first frame and the outline around a part are
// drawn. The first frame shows the command from the README; the example app loads the agent itself. Windows are 250 ms
// here, not 1 s, so that the charts fill up sooner.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const out = resolve(process.argv[2] ?? 'dashboard.gif');
const APP = 'http://127.0.0.1:3000';
const DASHBOARD = 'http://127.0.0.1:7070';
const WIDTH = 1000;
const CAPTION = 60;
const VIEW = 480;
const WARM_UP_MS = 32_000;

const dir = mkdtempSync(join(tmpdir(), 'dashboard-demo-'));
const app = spawn(process.execPath, ['examples/express-app/app.mjs'], {
  cwd: root,
  env: { ...process.env, APP_PORT: '3000' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
const serve = spawn(
  process.execPath,
  ['dist/esm/cli/bin.js', 'serve', '--window-ms', '250', '--alert', 'eventLoop.max>50ms'],
  { cwd: root, stdio: [app.stdout, 'ignore', 'inherit'] },
);
let browser;

const terminal = `<pre><b>$</b> npm install pharn-node-diagnostics
<b>$</b> node --import pharn-node-diagnostics/agent app.mjs | \\
    npx pharn-node-diagnostics serve --alert 'eventLoop.max>50ms'

<i>pharn-node-diagnostics: dashboard at ${DASHBOARD}</i></pre>`;
const frames = [];

try {
  browser = await chromium.launch();
  const dashboard = await browser.newPage({ viewport: { width: WIDTH, height: VIEW } });
  const frame = await browser.newPage({ viewport: { width: WIDTH, height: CAPTION + VIEW } });

  const add = async (seconds, caption, body) => {
    await frame.setContent(`<style>
      body { margin: 0; background: #0f1720; color: #e6edf3; }
      p { margin: 0; padding: 0 22px; font: 600 23px/${CAPTION}px Inter, 'DejaVu Sans', sans-serif; }
      pre { margin: 60px 36px; font: 20px/36px 'DejaVu Sans Mono', Menlo, monospace; }
      b { color: #6fcf8e; } i { color: #8b9aa8; font-style: normal; } img { display: block; }
      </style><p>${caption}</p>${body}`);
    await frame.screenshot({ path: join(dir, `${frames.length}.png`) });
    frames.push(seconds);
  };
  const shoot = async (seconds, caption, focus) => {
    await dashboard.evaluate((id) => {
      for (const section of document.querySelectorAll('section')) section.style.outline = '';
      const target = id && document.querySelector(id);
      const slow = target && [...target.children].find((row) => row.textContent.includes('/slow'));
      const marked = slow ?? target?.closest('section');
      if (marked) marked.style.outline = '4px solid #e07a1f';
    }, focus);
    const png = await dashboard.screenshot();
    await add(
      seconds,
      caption,
      `<img src="data:image/png;base64,${png.toString('base64')}" width="${WIDTH}">`,
    );
  };

  for (let tries = 0; ; tries += 1) {
    const up = await Promise.all([fetch(APP), fetch(DASHBOARD)]).catch(() => undefined);
    if (up) break;
    if (tries === 50) throw new Error('the example app or the dashboard did not start');
    await sleep(100);
  }
  await dashboard.goto(DASHBOARD);
  const traffic = setInterval(() => void fetch(`${APP}/fast`).catch(() => undefined), 400);
  await sleep(WARM_UP_MS);

  await add(3.2, '1. Start your app with the agent.', terminal);
  for (let i = 0; i < 5; i += 1) {
    await shoot(0.5, '2. The dashboard follows your app live.');
    await sleep(500);
  }
  await fetch(`${APP}/slow`);
  await dashboard.waitForFunction(() =>
    /max \d{3,}/.test(document.querySelector('#lag').textContent),
  );
  await shoot(3.6, '3. Something blocks the event loop for 200 ms.', '#lag');
  await dashboard.waitForFunction(() => document.querySelectorAll('#alerts li').length >= 2);
  await dashboard.evaluate(() => window.scrollTo(0, 560));
  await shoot(3, '4. An alert says when it started and when it ended.', '#alerts');
  await sleep(600);
  clearInterval(traffic);
  await dashboard.evaluate(() =>
    document.querySelector('#waterfall').closest('section').scrollIntoView(),
  );
  await shoot(4, '5. The request list shows which request it was.', '#waterfall');

  // ffmpeg's concat reader drops the last duration unless the last file is named once more.
  const list = frames.flatMap((seconds, i) => [`file '${i}.png'`, `duration ${seconds}`]);
  list.push(`file '${frames.length - 1}.png'`);
  writeFileSync(join(dir, 'frames.txt'), `${list.join('\n')}\n`);
  const filter =
    'fps=20,split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle';
  execFileSync(
    'ffmpeg',
    // prettier-ignore
    ['-y', '-loglevel', 'error', '-f', 'concat', '-i', 'frames.txt', '-vf', filter, '-loop', '0', out],
    { cwd: dir, stdio: 'inherit' },
  );
  const total = frames.reduce((sum, seconds) => sum + seconds, 0);
  console.log(`${out}: ${frames.length} frames, ${total.toFixed(1)} s`);
} finally {
  await browser?.close();
  app.kill();
  serve.kill();
  rmSync(dir, { recursive: true, force: true });
}
