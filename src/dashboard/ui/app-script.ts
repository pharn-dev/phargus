import { summarizeRange } from './range-model.js';
import { buildCommitMarks, buildSparkline } from './sparkline-model.js';
import { buildWaterfall } from './waterfall-model.js';

/**
 * The dashboard client, served verbatim as one classic script (no import/export). Vanilla JS with
 * string concatenation only: the String.raw templates must hold no backtick and no dollar-brace
 * sequence. The waterfall and sparkline layout functions and the range summary are embedded as their
 * own compiled text, so the unit-tested functions are the ones the browser runs; each is assigned to
 * a var because a minifier may rename the function itself.
 */
export const APP_SCRIPT: string =
  String.raw`(function () {
  'use strict';

  var MAX_ALERTS = 20;
  var MAX_ERRORS = 20;
  var MAX_DEOPT_WINDOWS = 20;
  var MAX_TRACES = 20;
  var MAX_SPANS = 500;
  var MAX_WINDOWS = 300;
  var TREND_HEIGHT = 40;
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var BACKOFF_START_MS = 1000;
  var BACKOFF_CAP_MS = 30000;
  var STALE_MIN_MS = 5000;
  var DRAG_MIN_PX = 3;
  var RANGE_HINT =
    'Live: the cards show the latest window. Drag across a sparkline or move a handle to pick a range.';

  var buildWaterfall = ` +
  buildWaterfall.toString() +
  String.raw`;

  var buildSparkline = ` +
  buildSparkline.toString() +
  String.raw`;

  var buildCommitMarks = ` +
  buildCommitMarks.toString() +
  String.raw`;

  var summarizeRange = ` +
  summarizeRange.toString() +
  String.raw`;

  function formatMs(ns) {
    return (ns / 1e6).toFixed(1) + ' ms';
  }

  function formatMiB(bytes) {
    return (bytes / 1048576).toFixed(1) + ' MiB';
  }

  function formatTime(epochMs) {
    try {
      return new Date(epochMs).toISOString();
    } catch (error) {
      return String(epochMs);
    }
  }

  /** Splits complete SSE frames out of the buffer; returns the frames and the unfinished rest. */
  function splitFrames(buffer) {
    var frames = [];
    var index = buffer.indexOf('\n\n');
    while (index !== -1) {
      frames.push(buffer.slice(0, index));
      buffer = buffer.slice(index + 2);
      index = buffer.indexOf('\n\n');
    }
    return { frames: frames, rest: buffer };
  }

  /** One frame to { event, data }; a frame of only comment lines (the heartbeat) gives null. */
  function parseFrame(frame) {
    var event = 'message';
    var dataLines = [];
    var lines = frame.split('\n');
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      if (line === '' || line.charAt(0) === ':') {
        continue;
      }
      var colon = line.indexOf(':');
      var field = colon === -1 ? line : line.slice(0, colon);
      var value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.charAt(0) === ' ') {
        value = value.slice(1);
      }
      if (field === 'event') {
        event = value;
      } else if (field === 'data') {
        dataLines.push(value);
      }
    }
    if (dataLines.length === 0) {
      return null;
    }
    return { event: event, data: dataLines.join('\n') };
  }

  function init() {
    var meta = document.querySelector('meta[name="pharn-node-diagnostics-events"]');
    var statusEl = document.getElementById('status');
    var commitEl = document.getElementById('commit');
    var droppedEl = document.getElementById('dropped');
    var pharnEl = document.getElementById('pharn');
    var lagEl = document.getElementById('lag');
    var memoryEl = document.getElementById('memory');
    var gcEl = document.getElementById('gc');
    var gcKindsEl = document.getElementById('gc-kinds');
    var backpressureEl = document.getElementById('backpressure');
    var hotspotsEl = document.getElementById('hotspots');
    var alertsEl = document.getElementById('alerts');
    var emptyEl = document.getElementById('alerts-empty');
    var errorsEl = document.getElementById('errors');
    var errorsEmptyEl = document.getElementById('errors-empty');
    var deoptsEl = document.getElementById('deopts');
    var deoptsEmptyEl = document.getElementById('deopts-empty');
    var waterfallEl = document.getElementById('waterfall');
    var waterfallEmptyEl = document.getElementById('waterfall-empty');
    var waterfallDroppedEl = document.getElementById('waterfall-dropped');
    var regressionEl = document.getElementById('regression');
    var regressionEmptyEl = document.getElementById('regression-empty');
    var windowEndEls = document.querySelectorAll('.window-end');
    var rangeTextEl = document.getElementById('range-text');
    var rangeFromEl = document.getElementById('range-from');
    var rangeToEl = document.getElementById('range-to');
    var rangeResetEl = document.getElementById('range-reset');
    // Only on a page whose server persists windows.
    var loadOlderEl = document.getElementById('load-older');
    var loadOlderStatusEl = document.getElementById('load-older-status');

    if (
      !meta ||
      !statusEl ||
      !commitEl ||
      !droppedEl ||
      !pharnEl ||
      !lagEl ||
      !memoryEl ||
      !gcEl ||
      !gcKindsEl ||
      !backpressureEl ||
      !hotspotsEl ||
      !alertsEl ||
      !emptyEl ||
      !errorsEl ||
      !errorsEmptyEl ||
      !deoptsEl ||
      !deoptsEmptyEl ||
      !waterfallEl ||
      !waterfallEmptyEl ||
      !waterfallDroppedEl ||
      !regressionEl ||
      !regressionEmptyEl ||
      !rangeTextEl ||
      !rangeFromEl ||
      !rangeToEl ||
      !rangeResetEl
    ) {
      console.error('pharn-node-diagnostics dashboard: the page is missing an expected element');
      if (statusEl) {
        statusEl.textContent = 'error: the page is incomplete';
        statusEl.className = 'status-error';
      }
      return;
    }

    var eventsUrl = new URL(meta.getAttribute('content') || 'events', document.baseURI);
    var backoffMs = BACKOFF_START_MS;
    var retryTimer = null;
    // Staleness: windows close only when a later sample arrives, so a frozen app sends nothing.
    var connected = false;
    var stale = false;
    var lastWindowAt = 0;
    var windowMs = 0;
    // The latest window received, and the picked range: inclusive indexes into shown, null when live.
    var latest = null;
    var range = null;

    function setStatus(text, kind) {
      statusEl.textContent = text;
      statusEl.className = 'status-' + kind;
    }

    function countWindows(count) {
      return count + (count === 1 ? ' window' : ' windows');
    }

    /** The cards' figures, for one window or for a summarizeRange result (which has a count). */
    function renderWindow(w) {
      var isRange = w.windows !== undefined;
      lagEl.textContent = 'p99 ' + formatMs(w.eventLoop.p99) + ' · max ' + formatMs(w.eventLoop.max);
      memoryEl.textContent = isRange
        ? 'peak heap ' + formatMiB(w.memory.heapUsedMax) + ' · peak rss ' + formatMiB(w.memory.rssMax)
        : 'heap ' + formatMiB(w.memory.heapUsedLast) + ' · rss ' + formatMiB(w.memory.rssLast);
      gcEl.textContent =
        w.gc.count +
        ' collections · ' +
        formatMs(w.gc.totalPause) +
        ' total pause · ' +
        formatMs(w.gc.maxPause) +
        ' max';
      renderGcKinds(w.gc.kinds);
      var when = isRange
        ? countWindows(w.windows) + ', ' + formatTime(w.start) + ' to ' + formatTime(w.end)
        : 'window ending ' + formatTime(w.end);
      for (var i = 0; i < windowEndEls.length; i += 1) {
        windowEndEls[i].textContent = when;
      }
      renderBackpressure(w.backpressure);
    }

    /** One live window: the cards show it unless a range is picked; the header always follows it. */
    function receiveWindow(w) {
      if (range === null) {
        renderWindow(w);
      }
      latest = w;
      lastWindowAt = Date.now();
      windowMs = w.end - w.start;
      if (stale) {
        stale = false;
        setStatus('live', 'live');
      }
      renderDropped(w.dropped || { samples: 0, spans: 0 });
      renderCommit(w.commit);
    }

    /** The collections by kind of the window or range on the cards; hidden when it carries none. */
    function renderGcKinds(kinds) {
      gcKindsEl.hidden = !kinds;
      gcKindsEl.textContent = kinds
        ? kinds.minor +
          ' minor · ' +
          kinds.major +
          ' major · ' +
          kinds.incremental +
          ' incremental · ' +
          kinds.weakcb +
          ' weakcb'
        : '';
    }

    /** The short sha of the commit the latest window's process ran, or that it is unknown. */
    function renderCommit(commit) {
      if (typeof commit === 'string' && commit !== '') {
        commitEl.textContent = 'commit ' + commit.slice(0, 7);
        commitEl.title = commit;
      } else {
        commitEl.textContent = 'commit unknown';
        commitEl.removeAttribute('title');
      }
    }

    function renderDropped(dropped) {
      var errors = dropped.errors || 0;
      droppedEl.textContent =
        'agent dropped ' +
        dropped.samples +
        ' samples, ' +
        dropped.spans +
        ' spans' +
        (errors > 0 ? ', ' + errors + ' handled errors over the rate cap' : '');
      droppedEl.hidden = dropped.samples === 0 && dropped.spans === 0 && errors === 0;
      waterfallDroppedEl.hidden = dropped.spans === 0;
    }

    /** The pharn.dev link's count of accepted requests whose errors had no in-app frame. */
    function renderPharn(status) {
      var count = status.noInAppFrames;
      pharnEl.textContent =
        'pharn.dev: ' +
        count +
        (count === 1 ? ' error batch' : ' error batches') +
        ' sent with no in-app frame; check --repo-root';
      pharnEl.hidden = false;
    }

    /** Runs every second: after max(3 windows, 5 s) without a window, a live stream reads stale. */
    function checkStale() {
      if (!connected || lastWindowAt === 0) {
        return;
      }
      var silentMs = Date.now() - lastWindowAt;
      if (silentMs >= Math.max(3 * windowMs, STALE_MIN_MS)) {
        stale = true;
        setStatus('stale: no data for ' + Math.floor(silentMs / 1000) + ' s', 'error');
      }
    }

    /** An empty sparkline (one polyline per series) and its max label, inserted after the figure. */
    function createTrend(figureEl, lineCount) {
      var svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', 'trend');
      svg.setAttribute('viewBox', '0 0 ' + (MAX_WINDOWS - 1) + ' ' + TREND_HEIGHT);
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.setAttribute('aria-hidden', 'true');
      // First, so the lines paint over the picked range's highlight.
      var rangeEl = document.createElementNS(SVG_NS, 'rect');
      rangeEl.setAttribute('class', 'trend-range');
      rangeEl.setAttribute('y', '0');
      rangeEl.setAttribute('height', String(TREND_HEIGHT));
      rangeEl.setAttribute('width', '0');
      svg.appendChild(rangeEl);
      var lines = [];
      for (var i = 0; i < lineCount; i += 1) {
        var line = document.createElementNS(SVG_NS, 'polyline');
        line.setAttribute('class', 'trend-line trend-line-' + i);
        svg.appendChild(line);
        lines.push(line);
      }
      var marks = document.createElementNS(SVG_NS, 'g');
      svg.appendChild(marks);
      var maxEl = document.createElement('p');
      maxEl.className = 'trend-max';
      figureEl.parentNode.insertBefore(maxEl, figureEl.nextSibling);
      figureEl.parentNode.insertBefore(svg, maxEl);
      return { svg: svg, rangeEl: rangeEl, lines: lines, marks: marks, maxEl: maxEl };
    }

    /** One dashed vertical line per commit change, at the window where the new commit starts. */
    function drawCommitMarks(marksEl, xs) {
      while (marksEl.firstChild) {
        marksEl.removeChild(marksEl.firstChild);
      }
      for (var i = 0; i < xs.length; i += 1) {
        var line = document.createElementNS(SVG_NS, 'line');
        line.setAttribute('class', 'trend-commit');
        line.setAttribute('x1', String(xs[i]));
        line.setAttribute('x2', String(xs[i]));
        line.setAttribute('y1', '0');
        line.setAttribute('y2', String(TREND_HEIGHT));
        marksEl.appendChild(line);
      }
    }

    // The last MAX_WINDOWS windows' figures, oldest first; each trend draws some of their keys.
    var recent = [];
    // The entries on screen: a copy of recent, refreshed only while live, so a picked range stays put.
    var shown = [];
    var trends = [
      { view: createTrend(lagEl, 1), keys: ['lag'], format: formatMs },
      { view: createTrend(memoryEl, 2), keys: ['heap', 'rss'], format: formatMiB },
      { view: createTrend(gcEl, 1), keys: ['gc'], format: formatMs },
      { view: createTrend(backpressureEl, 1), keys: ['stall'], format: formatMs },
    ];

    /** X units in the sparklines: loaded older windows widen them. */
    function slotCount() {
      return Math.max(MAX_WINDOWS, shown.length);
    }

    function drawTrends() {
      if (range === null) {
        shown = recent.slice();
      }
      var slots = slotCount();
      var commitXs = buildCommitMarks(
        shown.map(function (figures) {
          return figures.commit;
        }),
        slots,
      );
      for (var t = 0; t < trends.length; t += 1) {
        var trend = trends[t];
        var series = trend.keys.map(function (key) {
          return shown.map(function (figures) {
            return figures[key];
          });
        });
        var sparkline = buildSparkline(series, slots, TREND_HEIGHT);
        trend.view.svg.setAttribute('viewBox', '0 0 ' + (slots - 1) + ' ' + TREND_HEIGHT);
        for (var j = 0; j < sparkline.points.length; j += 1) {
          trend.view.lines[j].setAttribute('points', sparkline.points[j]);
        }
        trend.view.maxEl.textContent = shown.length === 0 ? '' : 'max ' + trend.format(sparkline.max);
        drawCommitMarks(trend.view.marks, commitXs);
      }
      renderRange();
    }

    /** Sets one handle. The maximum goes first: a value above the current maximum is clamped. */
    function setHandle(handleEl, last, index, valueText) {
      handleEl.max = String(last);
      handleEl.value = String(index);
      handleEl.setAttribute('aria-valuetext', valueText);
    }

    /** The handles, the highlight on every sparkline and the line that says what the cards show. */
    function renderRange() {
      var last = Math.max(0, shown.length - 1);
      var from = range === null ? 0 : range.from;
      var to = range === null ? last : range.to;
      setHandle(
        rangeFromEl,
        last,
        from,
        range === null ? 'oldest window' : formatTime(shown[from].window.start),
      );
      setHandle(
        rangeToEl,
        last,
        to,
        range === null ? 'latest window' : formatTime(shown[to].window.end),
      );
      // Half a slot on each side, so a range of one window still has a width.
      var x = slotCount() - shown.length + from - 0.5;
      for (var t = 0; t < trends.length; t += 1) {
        trends[t].view.rangeEl.setAttribute('x', String(x));
        trends[t].view.rangeEl.setAttribute('width', range === null ? '0' : String(to - from + 1));
      }
      rangeTextEl.textContent =
        range === null
          ? RANGE_HINT
          : to -
            from +
            1 +
            ' of ' +
            countWindows(shown.length) +
            ' picked. Live updates continue; the latest window ended ' +
            formatTime(latest.end) +
            '.';
    }

    /** Shows the figures of shown[from] to shown[to], both included, until the range is reset. */
    function pick(from, to) {
      range = { from: from, to: to };
      renderRange();
      renderWindow(
        summarizeRange(
          shown.slice(from, to + 1).map(function (figures) {
            return figures.window;
          }),
        ),
      );
    }

    /** A handle moved, by pointer or keyboard; one that crosses the other pushes it along. */
    function onHandleInput(event) {
      if (shown.length === 0) {
        return;
      }
      var from = Number(rangeFromEl.value);
      var to = Number(rangeToEl.value);
      if (from > to) {
        if (event.target === rangeFromEl) {
          to = from;
        } else {
          from = to;
        }
      }
      pick(from, to);
    }

    function resetRange() {
      if (range === null) {
        return;
      }
      range = null;
      if (olderRequest !== null) {
        olderRequest.abort();
        olderRequest = null;
      }
      if (loadOlderStatusEl) {
        loadOlderStatusEl.textContent = '';
      }
      renderWindow(latest);
      trendsDirty = true;
      scheduleFrame();
    }

    /** The index in shown of the window drawn nearest to clientX. */
    function indexAt(svg, clientX) {
      var box = svg.getBoundingClientRect();
      var slots = slotCount();
      var slot = Math.round(((clientX - box.left) / box.width) * (slots - 1));
      return Math.min(shown.length - 1, Math.max(0, slot - (slots - shown.length)));
    }

    /** Lets a drag across the sparkline pick a range, and a click pick one window. */
    function addDrag(svg) {
      var drag = null;

      /** True for the pressed pointer; notes when it has moved far enough to be a drag. */
      function follows(event) {
        if (drag === null || event.pointerId !== drag.pointerId) {
          return false;
        }
        drag.moved = drag.moved || Math.abs(event.clientX - drag.clientX) > DRAG_MIN_PX;
        return true;
      }

      function pickTo(clientX) {
        var pressed = shown.indexOf(drag.anchor);
        // The pressed window can leave the page during the press: a live window pushes it out of a
        // full page, or a reconnect clears it. A drag then starts at the oldest, a click picks nothing.
        if (shown.length === 0 || (pressed === -1 && !drag.moved)) {
          return;
        }
        var anchor = Math.max(0, pressed);
        var index = drag.moved ? indexAt(svg, clientX) : anchor;
        pick(Math.min(anchor, index), Math.max(anchor, index));
      }

      svg.addEventListener('pointerdown', function (event) {
        // Ctrl+click opens the context menu on macOS, and its release may never arrive.
        if (event.button !== 0 || event.ctrlKey || !event.isPrimary || shown.length === 0) {
          return;
        }
        // Entries, not indexes: live windows shift the indexes until the first pick.
        drag = {
          pointerId: event.pointerId,
          clientX: event.clientX,
          anchor: shown[indexAt(svg, event.clientX)],
          before: range === null ? null : { from: shown[range.from], to: shown[range.to] },
          moved: false,
        };
        svg.setPointerCapture(event.pointerId);
      });
      svg.addEventListener('pointermove', function (event) {
        if (!follows(event)) {
          return;
        }
        if (event.buttons === 0) {
          // The release was lost; the pointer only hovers now.
          drag = null;
        } else if (drag.moved) {
          pickTo(event.clientX);
        }
      });
      svg.addEventListener('pointerup', function (event) {
        if (follows(event)) {
          pickTo(event.clientX);
          drag = null;
        }
      });
      // The browser took the gesture over, for example to scroll: back to what was shown before.
      svg.addEventListener('pointercancel', function (event) {
        if (!follows(event)) {
          return;
        }
        var before = drag.before;
        drag = null;
        var from = before === null ? -1 : shown.indexOf(before.from);
        if (from === -1) {
          resetRange();
        } else {
          pick(from, shown.indexOf(before.to));
        }
      });
    }

    /** The running request for older windows, or null. */
    var olderRequest = null;

    /** Asks the server for persisted windows older than the ones on screen and prepends them. */
    function loadOlder() {
      if (olderRequest !== null || shown.length === 0) {
        return;
      }
      if (range === null) {
        pick(0, shown.length - 1);
      }
      // The smallest start, not the first: starts step back when the monitored clock does.
      var before = shown[0].window.start;
      for (var i = 1; i < shown.length; i += 1) {
        before = Math.min(before, shown[i].window.start);
      }
      // A reset aborts it: the answer no longer belongs to what is on screen.
      var request = new AbortController();
      olderRequest = request;
      loadOlderStatusEl.textContent = 'Loading older windows';
      fetch(new URL('windows?before=' + before, document.baseURI).href, {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: request.signal,
      })
        .then(function (response) {
          if (!response.ok) {
            throw new Error('HTTP ' + response.status);
          }
          return response.json();
        })
        .then(function (body) {
          var older = body.windows.map(trendPoint);
          if (older.length === 0) {
            loadOlderStatusEl.textContent = 'No older windows are kept';
            return;
          }
          shown = older.concat(shown);
          range = { from: range.from + older.length, to: range.to + older.length };
          drawTrends();
          loadOlderStatusEl.textContent =
            'Loaded ' + older.length + ' older ' + (older.length === 1 ? 'window' : 'windows');
        })
        .catch(function (error) {
          if (request.signal.aborted) {
            return;
          }
          console.error('pharn-node-diagnostics dashboard: loading older windows failed', error);
          loadOlderStatusEl.textContent = 'Could not load older windows: ' + error.message;
        })
        .then(function () {
          if (olderRequest === request) {
            olderRequest = null;
          }
        });
    }

    var REGRESSION_UNITS = { 'eventLoop.p99': formatMs, heapAfterGc: formatMiB };

    /** One commit's side: short sha, median (– with no windows) and how many windows it holds. */
    function describeSide(side, format) {
      return (
        side.commit.slice(0, 7) +
        ' ' +
        (side.windows === 0 ? '–' : format(side.value)) +
        ' (' +
        side.windows +
        ' windows)'
      );
    }

    /** Request time per route template: a line per compared one, then what was left out. */
    function renderRouteRegression(routes) {
      function addLine(text, verdict) {
        var item = document.createElement('li');
        if (verdict) {
          item.className = 'verdict-' + verdict;
        }
        item.textContent = 'request time' + text;
        regressionEl.appendChild(item);
      }
      for (var i = 0; i < routes.comparisons.length; i += 1) {
        var c = routes.comparisons[i];
        addLine(
          ' ' +
            c.route +
            ': ' +
            c.verdict.replace(/-/g, ' ') +
            ' — ' +
            describeSide(c.previous, formatMs) +
            ' → ' +
            describeSide(c.current, formatMs),
          c.verdict,
        );
      }
      var few = routes.notEnoughData;
      if (few > 0) {
        addLine(': not enough data for ' + few + (few === 1 ? ' route' : ' routes'));
      }
      var dropped = routes.dropped;
      if (dropped > 0) {
        addLine(
          ': ' +
            dropped +
            (dropped === 1 ? ' request' : ' requests') +
            ' not counted (too many routes in one window)',
        );
      }
    }

    /**
     * The running commit against the previous one: one line per measure, then the routes, replaced
     * on each report.
     */
    function renderRegression(report) {
      while (regressionEl.firstChild) {
        regressionEl.removeChild(regressionEl.firstChild);
      }
      var comparisons = report.comparisons || [];
      for (var i = 0; i < comparisons.length; i += 1) {
        var c = comparisons[i];
        var format = REGRESSION_UNITS[c.measure] || String;
        var item = document.createElement('li');
        item.className = 'verdict-' + c.verdict;
        item.textContent =
          c.measure +
          ': ' +
          c.verdict.replace(/-/g, ' ') +
          ' — ' +
          describeSide(c.previous, format) +
          ' → ' +
          describeSide(c.current, format);
        regressionEl.appendChild(item);
      }
      if (report.routes) {
        renderRouteRegression(report.routes);
      }
      regressionEmptyEl.hidden = comparisons.length > 0;
    }

    function clearRegression() {
      while (regressionEl.firstChild) {
        regressionEl.removeChild(regressionEl.firstChild);
      }
      regressionEmptyEl.hidden = false;
    }

    function renderBackpressure(bp) {
      while (hotspotsEl.firstChild) {
        hotspotsEl.removeChild(hotspotsEl.firstChild);
      }
      if (bp.events === 0) {
        backpressureEl.textContent = 'No stalls';
        return;
      }
      backpressureEl.textContent =
        bp.events +
        ' stalls · ' +
        formatMs(bp.totalStall) +
        ' total · ' +
        formatMs(bp.maxStall) +
        ' max';
      var hotspots = bp.hotspots || [];
      for (var i = 0; i < hotspots.length; i += 1) {
        var h = hotspots[i];
        var item = document.createElement('li');
        item.textContent =
          h.site +
          ' — ' +
          h.events +
          ' stalls · ' +
          formatMs(h.totalStall) +
          ' total · ' +
          formatMs(h.maxStall) +
          ' max';
        hotspotsEl.appendChild(item);
      }
    }

    function addAlert(a) {
      var item = document.createElement('li');
      if (a.kind === 'new-since-commit') {
        item.textContent =
          'new since commit ' +
          a.commit +
          ' — ' +
          a.class +
          ' ' +
          a.signature +
          ' (not on ' +
          a.previousCommit +
          ') ' +
          formatTime(a.windowEnd);
      } else if (a.kind === 'rule') {
        var last = a.findings[a.findings.length - 1];
        item.textContent =
          'rule ' +
          a.ruleId +
          ' ' +
          a.state +
          (last
            ? ' — ' + last.message + ' in the window starting ' + formatTime(last.windowStart)
            : '') +
          (a.count > 1 ? ' (+' + (a.count - 1) + ' more)' : '') +
          (last ? '' : ' ' + formatTime(a.windowEnd));
      } else {
        item.textContent =
          a.ruleId +
          ' ' +
          a.state +
          ' — ' +
          a.metric +
          ' ' +
          a.comparison +
          ' ' +
          a.threshold +
          ' (observed ' +
          a.observed +
          ') ' +
          formatTime(a.windowEnd);
      }
      alertsEl.insertBefore(item, alertsEl.firstChild);
      while (alertsEl.children.length > MAX_ALERTS) {
        alertsEl.removeChild(alertsEl.lastChild);
      }
      emptyEl.hidden = true;
    }

    /** One line per error: time, class, code, origin, message (when the agent sent one), top frame, trace. */
    function describeError(e) {
      var text = formatTime(e.timestamp) + ' ' + e.class;
      if (e.code) {
        text += ' [' + e.code + ']';
      }
      text += ' (' + e.origin + ')';
      if (e.message) {
        text += ': ' + e.message;
      }
      var top = e.frames && e.frames[0];
      if (top) {
        text +=
          ' at ' + (top.function ? top.function + ' ' : '') + top.file + ':' + top.line + ':' + top.column;
      }
      if (e.traceId) {
        text += ' · trace ' + e.traceId;
      }
      return text;
    }

    /** Lists a window's errors, newest first; a window that received more says how many it left out. */
    function addErrors(errors) {
      if (!errors || !errors.items) {
        return;
      }
      for (var i = 0; i < errors.items.length; i += 1) {
        var item = document.createElement('li');
        item.textContent = describeError(errors.items[i]);
        errorsEl.insertBefore(item, errorsEl.firstChild);
      }
      if (errors.count > errors.items.length) {
        var more = document.createElement('li');
        more.textContent = '+' + (errors.count - errors.items.length) + ' more errors in this window';
        errorsEl.insertBefore(more, errorsEl.firstChild);
      }
      while (errorsEl.children.length > MAX_ERRORS) {
        errorsEl.removeChild(errorsEl.lastChild);
      }
      errorsEmptyEl.hidden = errorsEl.children.length > 0;
    }

    function clearErrors() {
      while (errorsEl.firstChild) {
        errorsEl.removeChild(errorsEl.firstChild);
      }
      errorsEmptyEl.hidden = false;
    }

    /** Lists a window's deoptimized functions as one item, so old windows leave the list whole. */
    function addDeopts(w) {
      var deopts = w.deopts;
      if (!deopts || !deopts.functions) {
        return;
      }
      var item = document.createElement('li');
      function addLine(text) {
        var line = document.createElement('div');
        line.textContent = formatTime(w.end) + ' ' + text;
        item.appendChild(line);
      }
      var more = deopts.count;
      for (var i = 0; i < deopts.functions.length; i += 1) {
        var f = deopts.functions[i];
        more -= f.count;
        addLine(
          f.name + ' — ' + f.count + (f.count === 1 ? ' deopt' : ' deopts') + ' · ' + f.reason,
        );
      }
      if (more > 0) {
        addLine('+' + more + (more === 1 ? ' more deopt' : ' more deopts'));
      }
      deoptsEl.insertBefore(item, deoptsEl.firstChild);
      while (deoptsEl.children.length > MAX_DEOPT_WINDOWS) {
        deoptsEl.removeChild(deoptsEl.lastChild);
      }
      deoptsEmptyEl.hidden = true;
    }

    function clearDeopts() {
      while (deoptsEl.firstChild) {
        deoptsEl.removeChild(deoptsEl.firstChild);
      }
      deoptsEmptyEl.hidden = false;
    }

    function clearAlerts() {
      while (alertsEl.firstChild) {
        alertsEl.removeChild(alertsEl.firstChild);
      }
      emptyEl.hidden = false;
    }

    var spans = [];

    function renderWaterfall(model) {
      while (waterfallEl.firstChild) {
        waterfallEl.removeChild(waterfallEl.firstChild);
      }
      for (var t = 0; t < model.traces.length; t += 1) {
        var trace = model.traces[t];
        var item = document.createElement('li');
        item.className = 'trace';
        for (var r = 0; r < trace.rows.length; r += 1) {
          var row = trace.rows[r];
          var rowEl = document.createElement('div');
          rowEl.className = row.isError ? 'row row-error' : 'row';
          var labelEl = document.createElement('span');
          labelEl.className = 'row-label';
          labelEl.textContent = (row.isError ? 'error ' : '') + row.label;
          var trackEl = document.createElement('span');
          trackEl.className = 'track';
          var barEl = document.createElement('span');
          barEl.className = 'bar';
          barEl.style.left = row.offsetPct + '%';
          barEl.style.width = row.widthPct + '%';
          trackEl.appendChild(barEl);
          rowEl.appendChild(labelEl);
          rowEl.appendChild(trackEl);
          item.appendChild(rowEl);
        }
        waterfallEl.appendChild(item);
      }
      waterfallEmptyEl.hidden = model.traces.length > 0;
    }

    // Renders run at most once per animation frame: a change sets its dirty flag and calls
    // scheduleFrame, and the one pending frame redraws whatever is dirty.
    var frameRequested = false;
    var waterfallDirty = false;
    var trendsDirty = false;

    function scheduleFrame() {
      if (!frameRequested) {
        frameRequested = true;
        requestAnimationFrame(onFrame);
      }
    }

    function onFrame() {
      frameRequested = false;
      try {
        if (trendsDirty) {
          trendsDirty = false;
          drawTrends();
        }
        if (waterfallDirty) {
          waterfallDirty = false;
          renderWaterfall(buildWaterfall(spans, MAX_TRACES));
        }
      } catch (error) {
        console.error('pharn-node-diagnostics dashboard: render failed', error);
        setStatus('error: render failed', 'error');
      }
    }

    function clearWaterfall() {
      spans = [];
      waterfallDirty = true;
      scheduleFrame();
    }

    function clearTrends() {
      recent = [];
      trendsDirty = true;
      scheduleFrame();
    }

    /** A window as the trends and the range keep it: errors, deopts and routes are listed elsewhere. */
    function trendPoint(w) {
      delete w.errors;
      delete w.deopts;
      delete w.routes;
      return {
        lag: w.eventLoop.p99,
        heap: w.memory.heapUsedLast,
        rss: w.memory.rssLast,
        gc: w.gc.totalPause,
        stall: w.backpressure.totalStall,
        commit: typeof w.commit === 'string' ? w.commit : undefined,
        window: w,
      };
    }

    /** Keeps the window's figures for the sparklines; they redraw on the next frame. */
    function addTrendPoint(w) {
      recent.push(trendPoint(w));
      if (recent.length > MAX_WINDOWS) {
        recent.shift();
      }
      trendsDirty = true;
      scheduleFrame();
    }

    function addSpan(span) {
      spans.push(span);
      if (spans.length > MAX_SPANS) {
        spans.shift();
      }
      waterfallDirty = true;
      scheduleFrame();
    }

    function handleFrame(frame) {
      var parsed = parseFrame(frame);
      if (parsed === null) {
        return;
      }
      if (
        parsed.event !== 'window' &&
        parsed.event !== 'alert' &&
        parsed.event !== 'span' &&
        parsed.event !== 'regression' &&
        parsed.event !== 'pharn'
      ) {
        return;
      }
      try {
        var payload = JSON.parse(parsed.data);
        if (parsed.event === 'window') {
          addErrors(payload.errors);
          addDeopts(payload);
          // A window that holds only errors has no figures to show.
          if (payload.count !== 0) {
            receiveWindow(payload);
            addTrendPoint(payload);
          }
        } else if (parsed.event === 'span') {
          addSpan(payload);
        } else if (parsed.event === 'regression') {
          renderRegression(payload);
        } else if (parsed.event === 'pharn') {
          renderPharn(payload);
        } else {
          addAlert(payload);
        }
      } catch (error) {
        console.error('pharn-node-diagnostics dashboard: bad ' + parsed.event + ' event', error);
        setStatus('error: bad ' + parsed.event + ' event', 'error');
      }
    }

    function scheduleRetry() {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
      }
      retryTimer = setTimeout(function () {
        retryTimer = null;
        connect();
      }, backoffMs);
      backoffMs = Math.min(backoffMs * 2, BACKOFF_CAP_MS);
    }

    function onDisconnect(error) {
      if (error) {
        console.error('pharn-node-diagnostics dashboard: stream error', error);
      }
      connected = false;
      stale = false;
      setStatus('reconnecting', 'reconnecting');
      scheduleRetry();
    }

    async function readLoop(reader) {
      var decoder = new TextDecoder();
      var buffer = '';
      while (true) {
        var result = await reader.read();
        if (result.done) {
          return;
        }
        buffer += decoder.decode(result.value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        var split = splitFrames(buffer);
        for (var i = 0; i < split.frames.length; i += 1) {
          handleFrame(split.frames[i]);
        }
        buffer = split.rest;
      }
    }

    function connect() {
      setStatus('connecting', 'reconnecting');
      fetch(eventsUrl.href, {
        headers: { accept: 'text/event-stream' },
        cache: 'no-store',
        credentials: 'same-origin',
      })
        .then(function (response) {
          if (response.status === 401 || response.status === 403) {
            setStatus('unauthorized — open the dashboard login link /login#token=… again', 'error');
            return null;
          }
          if (!response.ok || !response.body) {
            setStatus('error: HTTP ' + response.status, 'error');
            scheduleRetry();
            return null;
          }
          backoffMs = BACKOFF_START_MS;
          clearAlerts();
          clearRegression();
          clearErrors();
          clearDeopts();
          clearTrends();
          clearWaterfall();
          pharnEl.hidden = true;
          connected = true;
          setStatus('live', 'live');
          return readLoop(response.body.getReader()).then(function () {
            onDisconnect(null);
          });
        })
        .catch(onDisconnect);
    }

    for (var t = 0; t < trends.length; t += 1) {
      addDrag(trends[t].view.svg);
    }
    rangeFromEl.addEventListener('input', onHandleInput);
    rangeToEl.addEventListener('input', onHandleInput);
    rangeResetEl.addEventListener('click', resetRange);
    if (loadOlderEl && loadOlderStatusEl) {
      loadOlderEl.addEventListener('click', loadOlder);
    }
    renderRange();

    connect();
    setInterval(checkStale, 1000);
  }

  if (document.readyState !== 'loading') {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init);
  }
})();
`;
