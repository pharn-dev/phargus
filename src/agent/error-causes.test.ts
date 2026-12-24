import { describe, expect, it } from 'vitest';
import { buildErrorRecord, MAX_ERROR_CAUSES, MAX_ERROR_CLASS_LENGTH } from './error-record.js';
import { encodeNdjsonLine } from './ndjson-exporter.js';

// CORE-1127: an error line names the classes of the errors behind it, and nothing else about them.

const BASE = { origin: 'handled', pid: 4242, timestamp: 1_800_000_000_000 } as const;

class DatabaseError extends Error {}
class SocketError extends Error {}

function causesOf(value: unknown): string[] | undefined {
  return buildErrorRecord(value, BASE).causes;
}

describe('the causes of an error record', () => {
  it('are the class names along the cause chain, nearest first, right after the class; never a message', () => {
    const error = new TypeError('outer', {
      cause: new DatabaseError('password hunter2', { cause: new SocketError('10.0.0.1') }),
    });
    const record = buildErrorRecord(error, { ...BASE, includeMessage: true });
    expect(record.causes).toEqual(['DatabaseError', 'SocketError']);
    expect(Object.keys(record).slice(4, 6)).toEqual(['class', 'causes']);
    const line = encodeNdjsonLine(record);
    expect(line).not.toContain('hunter2');
    expect(line).not.toContain('10.0.0.1');
  });

  it('are absent, not empty, without a cause', () => {
    for (const value of [
      new Error('x'),
      new Error('x', { cause: undefined }),
      new Error('x', { cause: null }),
      new AggregateError([]),
      'text',
      null,
      undefined,
    ]) {
      expect(buildErrorRecord(value, BASE)).not.toHaveProperty('causes');
    }
  });

  it('follow the first error of an AggregateError, by name, unless it has a cause of its own', () => {
    const errors = [new SocketError('first'), new RangeError('second')];
    expect(causesOf(new AggregateError(errors))).toEqual(['SocketError']);
    expect(causesOf(new AggregateError(errors, 'x', { cause: new DatabaseError() }))).toEqual([
      'DatabaseError',
    ]);
    // Rebuilt from a worker thread it is a plain Error that kept its name.
    const rebuilt = Object.assign(new Error('x'), { name: 'AggregateError', errors });
    expect(causesOf(new Error('outer', { cause: rebuilt }))).toEqual(['Error', 'SocketError']);
    // Another error with an `errors` list (a validation error) is not followed.
    expect(causesOf(Object.assign(new Error('x'), { errors: [{ path: 'a' }] }))).toBeUndefined();
    for (const odd of [undefined, 'text', 7, [null], {}]) {
      expect(
        causesOf(Object.assign(new Error('x'), { name: 'AggregateError', errors: odd })),
      ).toBeUndefined();
    }
  });

  it('name a cause that is not an error by its type, and end there', () => {
    expect(causesOf(new Error('x', { cause: 'secret text' }))).toEqual(['string']);
    expect(causesOf(new Error('x', { cause: { status: 500 } }))).toEqual(['Object']);
  });

  it(`stop after ${String(MAX_ERROR_CAUSES)} causes and at one already seen, each name cut`, () => {
    let chain = new Error('innermost');
    for (let i = 0; i < 10_000; i += 1) chain = new Error('x', { cause: chain });
    expect(causesOf(chain)).toEqual(['Error', 'Error', 'Error']);

    const self = new Error('x');
    self.cause = self;
    expect(causesOf(self)).toBeUndefined();
    const inner = new RangeError('x');
    const outer = new TypeError('x', { cause: inner });
    inner.cause = outer;
    expect(causesOf(outer)).toEqual(['RangeError']);

    const Named = { [`N${'n'.repeat(500)}`]: class {} };
    const long = new (Object.values(Named)[0] as new () => object)();
    expect(causesOf(new Error('x', { cause: long }))?.[0]).toHaveLength(MAX_ERROR_CLASS_LENGTH);
  });

  it('never throw: a getter that throws, a revoked proxy and an endless proxy are contained', () => {
    const throwing = Object.defineProperty(new Error('x'), 'cause', {
      get(): never {
        throw new Error('no');
      },
    });
    expect(causesOf(throwing)).toBeUndefined();

    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(causesOf(proxy)).toBeUndefined();
    expect(causesOf(new Error('x', { cause: proxy }))).toEqual(['Object']);
    expect(causesOf(Object.assign(new AggregateError([]), { errors: proxy }))).toBeUndefined();

    const endless = (): object => new Proxy({}, { get: () => endless() });
    expect(causesOf(endless())).toEqual(['Object', 'Object', 'Object']);
  });
});
