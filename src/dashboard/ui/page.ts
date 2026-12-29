/**
 * The dashboard page. Its asset and SSE URLs are plain relative paths: the page carries no
 * credential, the browser's session cookie authorizes each request. With `olderWindows` it can ask
 * the server for persisted windows older than the ones it holds.
 */
export function renderPage(olderWindows = false): string {
  const loadOlder = olderWindows
    ? `
<button type="button" id="load-older">Load older windows</button>
<p id="load-older-status" role="status"></p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="pharn-node-diagnostics-events" content="events">
<title>Pharn Node Diagnostics</title>
<link rel="stylesheet" href="app.css">
<script src="app.js" defer></script>
</head>
<body>
<header>
<h1>Pharn Node Diagnostics</h1>
<p id="commit">commit unknown</p>
<p id="status">connecting</p>
<p id="dropped" hidden></p>
<p id="pharn" hidden></p>
</header>
<main>
<section>
<h2>Event loop lag</h2>
<p id="lag" class="figure">–</p>
<p class="window-end"></p>
</section>
<section>
<h2>Memory</h2>
<p id="memory" class="figure">–</p>
<p class="window-end"></p>
</section>
<section>
<h2>GC</h2>
<p id="gc" class="figure">–</p>
<p id="gc-kinds" hidden></p>
<p class="window-end"></p>
</section>
<section>
<h2>Backpressure</h2>
<p id="backpressure" class="figure">–</p>
<p class="window-end"></p>
<ol id="hotspots" aria-label="Backpressure call sites"></ol>
</section>
<section aria-labelledby="range-heading">
<h2 id="range-heading">Time range</h2>
<p id="range-text"></p>
<label for="range-from">From</label>
<input type="range" id="range-from" min="0" max="0" step="1" value="0">
<label for="range-to">To</label>
<input type="range" id="range-to" min="0" max="0" step="1" value="0">
<button type="button" id="range-reset">Back to live</button>${loadOlder}
</section>
<section>
<h2>Errors</h2>
<ul id="errors" aria-label="Uncaught errors"></ul>
<p id="errors-empty">No errors yet</p>
</section>
<section>
<h2>Since the last commit change</h2>
<ul id="regression" aria-label="Running commit against the previous one"></ul>
<p id="regression-empty">No earlier commit to compare with</p>
<p class="advisory">Advisory: a commit is where a change was seen, not its cause.</p>
</section>
<section>
<h2>Alerts</h2>
<ul id="alerts"></ul>
<p id="alerts-empty">No alerts yet</p>
</section>
<section>
<h2>Deoptimizations</h2>
<ul id="deopts" aria-label="Deoptimized functions"></ul>
<p id="deopts-empty">None seen. Start the app with node --trace-deopt to list them.</p>
</section>
<section aria-labelledby="waterfall-heading">
<h2 id="waterfall-heading">Recent requests</h2>
<ol id="waterfall" aria-label="Trace waterfall"></ol>
<p id="waterfall-empty">No requests yet</p>
<p id="waterfall-dropped" hidden>The agent dropped spans, so older requests may be missing.</p>
</section>
</main>
</body>
</html>
`;
}
