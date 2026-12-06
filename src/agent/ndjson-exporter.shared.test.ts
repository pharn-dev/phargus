import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createNdjsonExporter } from './ndjson-exporter.js';

async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

function sink(): Writable {
  return new Writable({
    write(_chunk: Buffer | string, _encoding, callback) {
      callback();
    },
  });
}

describe('createNdjsonExporter with a shared destination', () => {
  it('does not end the destination and leaves none of its error listeners after stop()', async () => {
    const destination = sink();
    const before = destination.listenerCount('error');
    const exporter = createNdjsonExporter(destination, { shared: true });
    exporter.export({ a: 1 });
    await exporter.stop();
    expect(destination.writableEnded).toBe(false);
    expect(destination.listenerCount('error')).toBe(before);
  });

  it('a destination error settles an idle pipeline, then leaves the app listener and no other', async () => {
    const destination = sink();
    const appErrors: Error[] = [];
    destination.on('error', (err) => appErrors.push(err));
    const before = destination.listenerCount('error');
    const exporter = createNdjsonExporter(destination, { shared: true });
    exporter.export({ a: 1 });
    await settle();
    const failure = new Error('write EPIPE');
    destination.destroy(failure);
    await expect(exporter.done).rejects.toBe(failure);
    expect(destination.listenerCount('error')).toBe(before);
    expect(appErrors).toEqual([failure]);
    exporter.export({ a: 2 });
    expect(exporter.droppedRecords).toBe(1);
  });

  it('by default stop() ends the destination', async () => {
    const destination = sink();
    const exporter = createNdjsonExporter(destination);
    await exporter.stop();
    expect(destination.writableEnded).toBe(true);
  });
});
