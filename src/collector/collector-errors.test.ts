import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createCollector } from './index.js';
import {
  MAX_COLLECTED_ERROR_FRAMES,
  MAX_ERROR_STRING_LENGTH,
  parseErrorRecord,
} from './error-record.js';
import { createNdjsonDecoder } from './ndjson-decoder.js';
import { classifyRecord } from './record-guard.js';
import { parseWindowLine, serializeWindow } from './window-codec.js';
import { MAX_WINDOW_ERRORS, type AggregatedWindow } from './window.js';

const NOW = 1_700_000_000_000;

function makeSample(timestamp: number, pid = 7): Record<string, unknown> {
  return {
    timestamp,
    pid,
    eventLoop: { min: 1, max: 2, mean: 1, p50: 1, p99: 2 },
    memory: { heapUsed: 10, heapTotal: 20, rss: 30, external: 0, arrayBuffers: 0 },
    gc: { count: 0, totalPause: 0, maxPause: 0 },
    backpressure: { events: 0, totalStall: 0, maxStall: 0, hotspots: [] },
  };
}

function makeError(
  timestamp: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'error',
    pid: 7,
    timestamp,
    origin: 'uncaught',
    class: 'TypeError',
    code: 'ERR_X',
    traceId: 'c'.repeat(32),
    frames: [{ file: '/app/a.js', line: 3, column: 9, function: 'handler' }],
    ...extra,
  };
}

async function windowsOf(records: unknown[]): Promise<AggregatedWindow[]> {
  const collector = createCollector({ windowMs: 1000, capacity: 100 });
  await collector.consume(Readable.from(records));
  return collector.windows.snapshot();
}

describe('collector — error lines', () => {
  it('parseErrorRecord keeps the agent fields, cuts long strings and keeps the first frames', () => {
    const long = 'f'.repeat(MAX_ERROR_STRING_LENGTH + 100);
    const frames = Array.from({ length: 50 }, (_, i) => ({ file: long, line: i + 1, column: 1 }));
    const record = parseErrorRecord(
      makeError(NOW, { frames, message: long, class: long, extra: 'dropped' }),
      NOW,
    );
    expect(record?.frames).toHaveLength(MAX_COLLECTED_ERROR_FRAMES);
    expect(record?.frames[0]?.file).toHaveLength(MAX_ERROR_STRING_LENGTH);
    expect(record?.message).toHaveLength(MAX_ERROR_STRING_LENGTH);
    expect(record?.class).toHaveLength(MAX_ERROR_STRING_LENGTH);
    expect(record).not.toHaveProperty('extra');
  });

  it('parseErrorRecord rejects a line with a missing or wrong field', () => {
    const bad: Record<string, unknown>[] = [
      { pid: '7' },
      { timestamp: 1.5 },
      { timestamp: -1 },
      { timestamp: NOW + 25 * 60 * 60 * 1000 },
      { origin: 'caught' },
      { class: '' },
      { class: 1 },
      { code: 'ERR-X' },
      { message: 1 },
      { traceId: 'C'.repeat(32) },
      { route: 7 },
      { route: null },
      { causes: 'Error' },
      { causes: null },
      { causes: [''] },
      { causes: ['Error', 1] },
      { frames: 'x' },
      { frames: [{ file: '/a.js', line: 0, column: 1 }] },
      { frames: [{ file: '/a.js', line: 1, column: 1, function: 1 }] },
      { frames: [null] },
    ];
    for (const extra of bad) {
      expect(parseErrorRecord(makeError(NOW, extra), NOW), JSON.stringify(extra)).toBeUndefined();
      expect(classifyRecord(makeError(NOW, extra), NOW)).toBe('malformed');
    }
    expect(classifyRecord(makeError(NOW), NOW)).toBe('error');
    expect(parseErrorRecord([], NOW)).toBeUndefined();
  });

  it('keeps the route template, cut to the string cap, through a window and its persisted line', async () => {
    const [window] = await windowsOf([
      makeSample(NOW),
      makeError(NOW, { route: '/users/:id' }),
      makeError(NOW, { route: `/${'r'.repeat(MAX_ERROR_STRING_LENGTH)}` }),
      makeError(NOW),
    ]);
    const items = window?.errors?.items ?? [];
    expect(items[0]?.route).toBe('/users/:id');
    expect(items[1]?.route).toHaveLength(MAX_ERROR_STRING_LENGTH);
    expect(items[2]).not.toHaveProperty('route');
    expect(parseWindowLine(serializeWindow(window as AggregatedWindow))).toEqual(window);
  });

  it('keeps the first causes, cut to the string cap, through a window and its persisted line', async () => {
    const long = 'C'.repeat(MAX_ERROR_STRING_LENGTH + 1);
    const [window] = await windowsOf([
      makeSample(NOW),
      makeError(NOW, { causes: [long, 'DatabaseError', 'Error', 'Fourth'] }),
      makeError(NOW, { causes: [] }),
    ]);
    const items = window?.errors?.items ?? [];
    expect(items[0]?.causes).toEqual([
      long.slice(0, MAX_ERROR_STRING_LENGTH),
      'DatabaseError',
      'Error',
    ]);
    expect(items[1]).not.toHaveProperty('causes');
    // The cause chain does not change which group an error belongs to.
    expect(items[0]?.signature).toBe(items[1]?.signature);
    expect(parseWindowLine(serializeWindow(window as AggregatedWindow))).toEqual(window);
  });

  it('accepts origin handled (captureError) next to uncaught and rejection', async () => {
    for (const origin of ['uncaught', 'rejection', 'handled']) {
      expect(parseErrorRecord(makeError(NOW, { origin }), NOW)?.origin).toBe(origin);
    }
    const [window] = await windowsOf([makeError(NOW, { origin: 'handled' })]);
    expect(window?.errors?.items[0]?.origin).toBe('handled');
  });

  it('an error line counts in the window open when it arrives, and the window lists it without type and pid', async () => {
    const windows = await windowsOf([
      makeSample(NOW),
      makeSample(NOW + 500),
      // Later than the open window: still the window of the last samples.
      makeError(NOW + 1500),
    ]);
    expect(windows).toHaveLength(1);
    expect(windows[0]?.errors).toEqual({
      count: 1,
      items: [
        {
          timestamp: NOW + 1500,
          origin: 'uncaught',
          class: 'TypeError',
          code: 'ERR_X',
          traceId: 'c'.repeat(32),
          frames: [{ file: '/app/a.js', line: 3, column: 9, function: 'handler' }],
          signature: expect.stringMatching(/^v1:[0-9a-f]{64}$/) as unknown,
          signatureFlags: ['no-in-app-frames'],
        },
      ],
    });
  });

  it('a window without errors has no errors field; an error with no window open opens one at its time', async () => {
    const windows = await windowsOf([
      makeError(NOW + 200),
      makeSample(NOW + 300),
      makeSample(NOW + 1300),
    ]);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toMatchObject({ start: NOW, count: 1, errors: { count: 1 } });
    expect(windows[1]).not.toHaveProperty('errors');
  });

  it('lists at most MAX_WINDOW_ERRORS errors and counts every one', async () => {
    const errors = Array.from({ length: MAX_WINDOW_ERRORS + 5 }, (_, i) => makeError(NOW + i));
    const windows = await windowsOf([makeSample(NOW), ...errors]);
    expect(windows[0]?.errors?.count).toBe(MAX_WINDOW_ERRORS + 5);
    expect(windows[0]?.errors?.items).toHaveLength(MAX_WINDOW_ERRORS);
  });

  it('skips and counts a malformed error line, and keeps one from another process', async () => {
    const reasons: string[] = [];
    const collector = createCollector({
      windowMs: 1000,
      capacity: 10,
      onIgnored: (_record, reason) => reasons.push(reason),
    });
    await collector.consume(
      Readable.from([makeSample(NOW), makeError(NOW, { pid: 8 }), makeError(NOW, { class: '' })]),
    );
    expect(reasons).toEqual(['malformed']);
    expect(collector.ignored).toBe(1);
    expect(collector.windows.snapshot()[0]?.errors?.count).toBe(1);
  });

  it('a persisted window keeps its errors, and a line with bad errors is rejected', async () => {
    const [window] = await windowsOf([makeSample(NOW), makeError(NOW, { message: 'hi' })]);
    expect(window).toBeDefined();
    const line = serializeWindow(window as AggregatedWindow);
    expect(parseWindowLine(line)).toEqual(window);

    const raw = JSON.parse(line) as Record<string, unknown>;
    for (const errors of [
      'x',
      { count: 0, items: [makeError(NOW)] },
      { count: 1, items: [{ ...makeError(NOW), class: '' }] },
      { count: 99, items: Array.from({ length: MAX_WINDOW_ERRORS + 1 }, () => makeError(NOW)) },
      { count: 1.5, items: [] },
      { count: 1, items: [1] },
    ]) {
      expect(
        parseWindowLine(JSON.stringify({ ...raw, errors })),
        JSON.stringify(errors),
      ).toBeUndefined();
    }
    const { errors: _removed, ...withoutErrors } = raw;
    expect(_removed).toBeDefined();
    expect(parseWindowLine(JSON.stringify(withoutErrors))).not.toHaveProperty('errors');
  });

  it('an error carries the commit of a header line with a valid PHARN_NODE_DIAGNOSTICS_COMMIT, and keeps it when persisted', async () => {
    const sha = 'FA1EADE47B73733D6312D5ABFAD33CE9E4068081';
    const windows = await windowsOf([
      { type: 'header', pid: 7, commit: sha },
      makeSample(NOW),
      makeError(NOW + 10),
    ]);
    expect(windows[0]?.errors?.items[0]?.commit).toBe(sha.toLowerCase());
    expect(parseWindowLine(serializeWindow(windows[0] as AggregatedWindow))).toEqual(windows[0]);

    const raw = JSON.parse(serializeWindow(windows[0] as AggregatedWindow)) as {
      errors: { items: Record<string, unknown>[] };
    };
    const items = raw.errors.items.map((item) => ({ ...item, commit: 'not-a-sha' }));
    expect(
      parseWindowLine(JSON.stringify({ ...raw, errors: { count: 1, items } })),
    ).toBeUndefined();

    // Without a header, or with a header that names no commit, an error carries none.
    const plain = await windowsOf([{ type: 'header', pid: 7 }, makeSample(NOW), makeError(NOW)]);
    expect(plain[0]?.errors?.items[0]).not.toHaveProperty('commit');
  });

  it('the agent-only decoder treats an error line as agent data, not foreign', async () => {
    const decoder = createNdjsonDecoder({ agentOnly: true });
    const out: unknown[] = [];
    decoder.on('data', (record: unknown) => out.push(record));
    decoder.end(`${JSON.stringify(makeError(Date.now()))}\n{"level":30}\n`);
    await new Promise((resolve) => decoder.on('end', resolve));
    expect(out).toHaveLength(1);
    expect(decoder.foreign).toBe(1);
  });
});
