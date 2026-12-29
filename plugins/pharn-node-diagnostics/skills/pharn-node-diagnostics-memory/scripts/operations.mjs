import { open, stat, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pipeline } from 'node:stream/promises';
import {
  fileEvents,
  lines,
  classifyLine,
  quality,
  qualityTracker,
  spacingTracker,
  collectorAccepts,
  object,
} from './records.mjs';
import { resolvePharnNodeDiagnostics } from './upstream.mjs';

/** @typedef {import('./types.js').Event} Event */
/** @typedef {import('./types.js').Window} Window */
/** @typedef {import('./types.js').Rule} Rule */
/** @typedef {import('./types.js').AlertSink} AlertSink */
/** @typedef {import('./types.js').HeaderRecord} HeaderRecord */
/** @typedef {import('./types.js').Sample} Sample */
/** @typedef {import('./types.js').Span} Span */
/** @typedef {import('./types.js').ErrorRecord} ErrorRecord */

/** @param {string} path */
async function statIfPresent(path) {
  try {
    return await stat(path);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined;
    throw error;
  }
}

const ROTATED_AGAIN = 'NDJSON input rotated again before it was read; start a new collection';
const REMOVED = 'NDJSON input was removed; start a new collection';
const REPLACED = 'NDJSON input was replaced by another file, not rotated; start a new collection';

/**
 * The file `path` names now, opened, when it is no longer the file with inode `identity` and that
 * file is now `<path>.1` (the agent rotated it); undefined when `path` still names that file or is
 * missing while `<path>.1` is that file (briefly, between the agent's rename and its open, or for
 * good when that open failed). The decision reads the opened handle, not a separate stat of
 * `path`, so a file swapped in between cannot be adopted unchecked. It throws when the file was
 * lost: `<path>.1` is another file (a second rotation replaced the unread one), or no `<path>.1`
 * exists (the file was deleted, or replaced without a rotation), whether or not `path` exists.
 * @param {string} path @param {number} identity
 */
async function rotatedFile(path, identity) {
  /** @type {import('node:fs/promises').FileHandle} */ let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
    const renamed = await statIfPresent(path + '.1');
    // The agent renames before it opens, so a rotation never leaves both names missing.
    if (!renamed) throw new Error(REMOVED, { cause: error });
    if (renamed.ino !== identity) throw new Error(ROTATED_AGAIN, { cause: error });
    return undefined;
  }
  let adopted = false;
  try {
    if ((await handle.stat()).ino === identity) return undefined;
    const renamed = await statIfPresent(path + '.1');
    if (!renamed) throw new Error(REPLACED);
    if (renamed.ino !== identity) throw new Error(ROTATED_AGAIN);
    adopted = true;
    return handle;
  } finally {
    if (!adopted) await handle.close();
  }
}

/**
 * Follow `path` across the agent's own rotation, which closes a full file, renames it to
 * `<file>.1` and opens a new `<file>`, between lines: the open handle reads the renamed file to
 * its end, then reading continues from the start of the new one. A file that shrinks in place
 * (truncation), or a second rotation before the renamed file was read, would lose records, so
 * either one fails.
 * @param {string} path @param {AbortSignal} signal
 */
export async function* tail(path, signal) {
  let handle = await open(path, 'r');
  let identity = (await handle.stat()).ino;
  let position = 0;
  /** @type {import('node:fs/promises').FileHandle | undefined} */ let next;
  // One scratch buffer for the whole tail. Reuse is safe because the only consumer, lines(),
  // decodes each yielded chunk synchronously (StringDecoder copies any partial character)
  // before it asks this generator for the next read.
  const buffer = Buffer.alloc(64 * 1024);
  try {
    while (!signal.aborted) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead) {
        position += bytesRead;
        yield buffer.subarray(0, bytesRead);
        continue;
      }
      if ((await handle.stat()).size < position)
        throw new Error('NDJSON input was truncated; start a new collection');
      if (next) {
        // The renamed file is read to its end; the agent closed it before the rename.
        await handle.close();
        handle = next;
        next = undefined;
        identity = (await handle.stat()).ino;
        position = 0;
        continue;
      }
      next = await rotatedFile(path, identity);
      // Lines the agent wrote after the read above are still in the renamed file: read them first.
      if (next) continue;
      try {
        await sleep(100, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  } finally {
    await next?.close();
    await handle.close();
  }
}

/** @param {string} path @param {AbortSignal} signal @param {import('./types.js').Quality} status @param {boolean} allowLogs */
async function* following(path, signal, status, allowLogs) {
  for await (const line of lines(tail(path, signal))) {
    const classified = classifyLine(line);
    if (classified.kind === 'empty') continue;
    if (classified.kind === 'record') yield classified.record;
    else if (allowLogs && classified.kind === 'log') status.ignoredLogs += 1;
    else {
      status.invalidRecords += 1;
      throw new Error('invalid NDJSON record while collecting');
    }
  }
}

/**
 * The interval gaps and stalls were judged at, where it came from, and the observed spacing of raw
 * samples (null without two of them). collect and rules read no manifest or conditions, so without
 * --interval-ms they judge at 1000: an observed spacing far from it means --interval-ms is needed.
 * @param {number} intervalMs @param {number | undefined} explicit @param {ReturnType<typeof spacingTracker>} spacing
 */
function sampling(intervalMs, explicit, spacing) {
  return {
    intervalMs,
    source: explicit === undefined ? 'default' : 'flag',
    observedIntervalMs: spacing.observedIntervalMs(),
  };
}

const SINK_TYPES = ['file', 'webhook'];

/**
 * Read collector alert sink configs. Only file and webhook sinks are accepted: a stdout sink
 * would interleave alert lines with this helper's JSON result.
 * @param {string} path @returns {Promise<Record<string, unknown>[]>}
 */
export async function readSinks(path) {
  /** @type {unknown} */ const input = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(input) || !input.length)
    throw new Error('--sinks must be a non-empty JSON array of sink configs');
  return input.map((entry, index) => {
    if (!object(entry) || typeof entry.type !== 'string' || !SINK_TYPES.includes(entry.type))
      throw new Error('sink ' + index + ': type must be file or webhook');
    return entry;
  });
}

/** @param {Record<string, unknown>[]} sinks */
function describeSinks(sinks) {
  // Never echo paths or webhook URLs: a URL can carry credentials.
  return sinks.map((sink) => ({
    type: String(sink.type),
    ...(typeof sink.name === 'string' ? { name: sink.name } : {}),
  }));
}

/**
 * Build ready AlertSink instances from validated --sinks config objects using Pharn Node Diagnostics 0.3+
 * sink factories.
 * @param {Record<string, unknown>[]} configs
 * @param {import('./types.js').CollectorModule} api
 * @param {(error: Error) => void} onError
 * @returns {AlertSink[]}
 */
function buildSinks(configs, api, onError) {
  return configs.map((entry) => {
    const name = typeof entry.name === 'string' ? entry.name : undefined;
    if (entry.type === 'file') {
      return api.createFileSink({
        path: /** @type {string} */ (entry.path),
        ...(name !== undefined ? { name } : {}),
        onError,
      });
    }
    const { url, headers, timeoutMs, retries, backoffMs, maxInFlight, closeTimeoutMs } = entry;
    return api.createWebhookSink({
      url: /** @type {string} */ (url),
      ...(name !== undefined ? { name } : {}),
      ...(headers !== undefined
        ? { headers: /** @type {Record<string, string>} */ (headers) }
        : {}),
      ...(timeoutMs !== undefined ? { timeoutMs: /** @type {number} */ (timeoutMs) } : {}),
      ...(retries !== undefined ? { retries: /** @type {number} */ (retries) } : {}),
      ...(backoffMs !== undefined ? { backoffMs: /** @type {number} */ (backoffMs) } : {}),
      ...(maxInFlight !== undefined ? { maxInFlight: /** @type {number} */ (maxInFlight) } : {}),
      ...(closeTimeoutMs !== undefined
        ? { closeTimeoutMs: /** @type {number} */ (closeTimeoutMs) }
        : {}),
      onError,
    });
  });
}

/** @param {{project: string, packageName?: string, file: string, follow?: boolean, allowLogs?: boolean, host?: string, port?: number, windowMs?: number, intervalMs?: number, capacity?: number, durationMs?: number, token?: string, alerts?: string, sinks?: string, allowedHosts?: string[], signal?: AbortSignal}} options */
export async function collect(options) {
  // Read and validate inputs before arming the duration timer and abort listener, so a bad
  // --alerts or --sinks file fails fast instead of leaving a pending timer behind.
  /** @type {Rule[] | undefined} */ const alerts = options.alerts
    ? JSON.parse(await readFile(options.alerts, 'utf8'))
    : undefined;
  const sinkConfigs = options.sinks ? await readSinks(options.sinks) : undefined;
  const upstream = await resolvePharnNodeDiagnostics(options.project, options.packageName);
  const collectorApi = /** @type {import('./types.js').CollectorModule} */ (
    /** @type {unknown} */ (
      upstream.load(
        'collector',
        sinkConfigs
          ? ['createCollector', 'createFileSink', 'createWebhookSink']
          : ['createCollector'],
      )
    )
  );
  const dashboardApi = /** @type {import('./types.js').DashboardModule} */ (
    /** @type {unknown} */ (upstream.load('dashboard', ['createDashboardServer']))
  );
  let sinkErrors = 0;
  /** @param {Error} error */
  const onSinkError = (error) => {
    sinkErrors += 1;
    process.stderr.write(JSON.stringify({ event: 'sink-error', message: error.message }) + '\n');
  };
  const alertSinks = sinkConfigs ? buildSinks(sinkConfigs, collectorApi, onSinkError) : undefined;
  // Records the collector skipped: other-process (a second pid on the stream, such as a restart
  // appending to the file or workers sharing it), malformed or foreign. They are not in the
  // windows, so the run reports them, and stderr says so the first time each reason occurs.
  /** @type {Record<import('./types.js').IgnoredReason, number>} */
  const ignoredRecords = { 'other-process': 0, malformed: 0, foreign: 0 };
  const collector = collectorApi.createCollector({
    windowMs: options.windowMs ?? 1000,
    capacity: options.capacity ?? 300,
    alerts,
    ...(alertSinks ? { sinks: alertSinks, onSinkError } : {}),
    onIgnored(_record, reason) {
      if (!ignoredRecords[reason])
        process.stderr.write(JSON.stringify({ event: 'records-ignored', reason }) + '\n');
      // A reason added by a later Pharn Node Diagnostics 0.4.x starts at 0 instead of turning the count into NaN.
      ignoredRecords[reason] = Math.min(Number.MAX_SAFE_INTEGER, (ignoredRecords[reason] ?? 0) + 1);
    },
  });
  // Arm the timer and abort listener only right before the region whose finally clears them;
  // createCollector can still throw (for example on invalid alert rules).
  const controller = new AbortController();
  const stop = () => controller.abort();
  options.signal?.addEventListener('abort', stop, { once: true });
  if (options.signal?.aborted) stop();
  const timer = options.durationMs ? setTimeout(stop, options.durationMs) : undefined;
  let dashboard;
  const status = quality();
  const intervalMs = options.intervalMs ?? 1000;
  const tracker = qualityTracker(status, intervalMs);
  const spacing = spacingTracker();
  // The collector follows the first pid of a sample, span, error or header it uses and skips the
  // samples and spans of the others (other-process, in ignoredRecords). Quality judges only the
  // records of that process, as the windows do: two processes interleaved on one stream would
  // otherwise read as gaps and counter resets, and a record it rejects (malformed) must not pick
  // the process.
  /** @type {number | undefined} */ let followedPid;
  try {
    dashboard = await dashboardApi.createDashboardServer({
      collector,
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 7070,
      token: options.token,
      ...(options.allowedHosts?.length ? { allowedHosts: options.allowedHosts } : {}),
    });
    process.stderr.write(
      JSON.stringify({ event: 'ready', url: dashboard.url, pid: process.pid }) + '\n',
    );
    const input = options.follow
      ? following(options.file, controller.signal, status, options.allowLogs ?? false)
      : fileEvents(options.file, status, {
          maxEvents: Number.MAX_SAFE_INTEGER,
          allowLogs: options.allowLogs,
          signal: controller.signal,
        });
    /** @returns {AsyncGenerator<HeaderRecord | Sample | Span | ErrorRecord>} */
    async function* records() {
      for await (const record of input) {
        if (controller.signal.aborted) break;
        const pid =
          record.event === 'header' ||
          record.event === 'sample' ||
          record.event === 'span' ||
          record.event === 'error'
            ? record.data.pid
            : undefined;
        const used = collectorAccepts(record);
        if (used) followedPid ??= pid;
        if (used && (pid === undefined || pid === followedPid)) {
          tracker.add(record);
          spacing.add(record);
        }
        if (record.event === 'header' || record.event === 'sample' || record.event === 'error')
          yield record.data;
        else if (record.event === 'span')
          yield { ...record.data, type: /** @type {const} */ ('span') };
        else
          throw new Error(
            'collect accepts raw headers, samples, spans and errors; use capture for persisted windows',
          );
      }
    }
    await collector.consume(records());
    if (status.invalidRecords) throw new Error('invalid input records: ' + status.invalidRecords);
    if (!controller.signal.aborted)
      await new Promise((resolve) =>
        controller.signal.addEventListener('abort', resolve, { once: true }),
      );
    return {
      schemaVersion: 1,
      command: 'collect',
      url: dashboard.url,
      windows: collector.windows.snapshot().length,
      spans: collector.spans.snapshot().length,
      alerts: collector.alerts.snapshot().length,
      sinks: sinkConfigs ? describeSinks(sinkConfigs) : [],
      sinkErrors,
      ignoredRecords,
      allowedHosts: options.allowedHosts ?? [],
      sampling: sampling(intervalMs, options.intervalMs, spacing),
      quality: status,
    };
  } finally {
    stop();
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', stop);
    await dashboard?.close();
    await collector.close();
  }
}

/**
 * Unlike summarize, replay buffers every record and may run sandboxed code per window, so it
 * keeps a 10,000-event default; --max-events raises it. It fills the caller's quality record
 * through the shared tracker, which judges only the file's records, never the aggregated windows.
 * @param {string} file @param {import('./types.js').CollectorModule} api @param {number} windowMs @param {number} [maxEvents] @param {number} [intervalMs] @param {import('./types.js').Quality} [status] @param {ReturnType<typeof spacingTracker>} [spacing] @returns {Promise<Window[]>}
 */
export async function readWindows(
  file,
  api,
  windowMs,
  maxEvents = 10_000,
  intervalMs = 1000,
  status = quality(),
  spacing = spacingTracker(),
) {
  /** @type {Window[]} */ const windows = [];
  /** @type {(HeaderRecord | Sample | ErrorRecord)[]} */ const rawRecords = [];
  let sampleCount = 0;
  let errorCount = 0;
  const tracker = qualityTracker(status, intervalMs);
  for await (const record of fileEvents(file, status, { maxEvents })) {
    tracker.add(record);
    spacing.add(record);
    if (record.event === 'window') windows.push(record.data);
    else if (record.event === 'sample') {
      sampleCount += 1;
      rawRecords.push(record.data);
    } else if (record.event === 'error') {
      errorCount += 1;
      rawRecords.push(record.data);
    } else if (record.event === 'header') {
      rawRecords.push(record.data);
    }
  }
  if (status.invalidRecords || status.truncated) {
    const causes = [];
    if (status.invalidRecords)
      causes.push(status.invalidRecords + ' invalid lines (rules does not apply --allow-logs)');
    if (status.truncated)
      causes.push('the ' + maxEvents + '-event cap was reached (raise it with --max-events)');
    throw new Error('rule replay requires valid, untruncated input: ' + causes.join('; '));
  }
  if (windows.length && sampleCount)
    throw new Error('rule replay cannot combine raw samples with already aggregated windows');
  // Raw errors next to windows would be in no window's errors.count: replay would drop them.
  if (windows.length && errorCount)
    throw new Error('rule replay cannot combine raw errors with already aggregated windows');
  // An error alone opens a collector window (count 0); headers alone open none. Aggregated
  // windows in the input are replayed as they are.
  if (!windows.length && (sampleCount || errorCount)) {
    /** @type {Partial<Record<import('./types.js').IgnoredReason, number>>} */ const ignored = {};
    const collector = api.createCollector({
      windowMs,
      capacity: 1,
      onIgnored(_record, reason) {
        ignored[reason] = (ignored[reason] ?? 0) + 1;
      },
    });
    const unsubscribe = collector.subscribe({
      window(window) {
        windows.push(window);
      },
    });
    try {
      await collector.consume(
        (async function* () {
          yield* rawRecords;
        })(),
      );
    } finally {
      unsubscribe();
      await collector.close();
    }
    // The collector follows the first pid it sees and skips the rest: windows built from part of
    // the input would replay rules over evidence that is silently incomplete.
    const skipped = Object.entries(ignored);
    if (skipped.length)
      throw new Error(
        'rule replay requires records the collector uses: it skipped ' +
          skipped.map(([reason, count]) => count + ' ' + reason).join(', ') +
          ' (other-process means more than one pid, such as a restart appending to the file;' +
          ' replay one process at a time)',
      );
  }
  if (!windows.length) throw new Error('no windows available for rule replay');
  return windows;
}

/** @param {{project: string, packageName?: string, file: string, mode: string, rules: string, windowMs?: number, intervalMs?: number, maxEvents?: number}} options */
export async function replayRules(options) {
  if (options.mode !== 'alerts' && options.mode !== 'sandbox')
    throw new Error('--mode must be alerts or sandbox');
  const upstream = await resolvePharnNodeDiagnostics(options.project, options.packageName);
  const api = /** @type {import('./types.js').CollectorModule} */ (
    /** @type {unknown} */ (upstream.load('collector', ['createCollector', 'createAlertEvaluator']))
  );
  const status = quality();
  const spacing = spacingTracker();
  const intervalMs = options.intervalMs ?? 1000;
  const windows = await readWindows(
    options.file,
    api,
    options.windowMs ?? 1000,
    options.maxEvents,
    intervalMs,
    status,
    spacing,
  );
  if (options.mode === 'alerts') {
    /** @type {Rule[]} */ const rules = JSON.parse(await readFile(options.rules, 'utf8'));
    /** @type {import('./types.js').Alert[]} */ const alerts = [];
    await pipeline(windows, api.createAlertEvaluator(rules), async (output) => {
      for await (const alert of output)
        alerts.push(/** @type {import('./types.js').Alert} */ (alert));
    });
    return {
      schemaVersion: 1,
      command: 'rules',
      mode: 'alerts',
      ok: true,
      windows: windows.length,
      sampling: sampling(intervalMs, options.intervalMs, spacing),
      quality: status,
      alerts,
    };
  }
  const plugins = /** @type {import('./types.js').PluginModule} */ (
    /** @type {unknown} */ (
      upstream.load('plugin-runner', ['createPluginRunner', 'loadRulesDirectory', 'runRules'])
    )
  );
  const loaded = await plugins.loadRulesDirectory(options.rules);
  if (!loaded.ok) throw new Error(loaded.error.code + ': ' + loaded.error.message);
  if (loaded.failures.length) throw new Error('some rule files could not be loaded');
  if (!loaded.rules.length) throw new Error('no .js rules found');
  const runner = plugins.createPluginRunner();
  try {
    const results = await plugins.runRules(runner, loaded.rules, windows);
    return {
      schemaVersion: 1,
      command: 'rules',
      mode: 'sandbox',
      ok: Object.values(results).every((result) => result.ok),
      windows: windows.length,
      sampling: sampling(intervalMs, options.intervalMs, spacing),
      quality: status,
      results,
    };
  } finally {
    await runner.close();
  }
}

/** @param {{project: string, packageName?: string, file?: string, before?: string, after?: string}} options */
export async function heap(options) {
  const upstream = await resolvePharnNodeDiagnostics(options.project, options.packageName);
  const api = /** @type {import('./types.js').AnalyzerModule} */ (
    /** @type {unknown} */ (
      upstream.load('analyzer', ['summarizeHeapSnapshot', 'diffHeapSnapshots'])
    )
  );
  if (options.file && !options.before && !options.after)
    return {
      schemaVersion: 1,
      command: 'heap',
      mode: 'summary',
      result: await api.summarizeHeapSnapshot(options.file),
      limitations: ['self size and object-name counts, not retained size or retaining paths'],
    };
  if (options.before && options.after && !options.file)
    return {
      schemaVersion: 1,
      command: 'heap',
      mode: 'diff',
      result: await api.diffHeapSnapshots(options.before, options.after),
      limitations: ['a size/count increase does not prove a leak'],
    };
  throw new Error('heap requires --file or both --before and --after');
}
