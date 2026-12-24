import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_ROUTE_LENGTH,
  routeOf,
  settleRoute,
  type RouteSource,
  type TraceStore,
} from './context.js';
import { recordRoute, setRecordRouteSink } from './record-route.js';

afterEach(() => {
  setRecordRouteSink(undefined);
});

function storeWith(route: TraceStore['route']): TraceStore {
  return { traceId: 'a'.repeat(32), route };
}

describe('recordRoute', () => {
  it('hands the request and the source to the sink, and does nothing without one', () => {
    const calls: [object | undefined, RouteSource][] = [];
    const request = {};
    const source = (): string => '/users/:id';
    recordRoute(request, source);
    setRecordRouteSink((...call) => {
      calls.push(call);
    });
    recordRoute(request, source);
    setRecordRouteSink(undefined);
    recordRoute(request, source);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe(request);
    expect(calls[0]?.[1]).toBe(source);
  });

  it('hands undefined to the sink for the request of the current async context', () => {
    const calls: [object | undefined, RouteSource][] = [];
    setRecordRouteSink((...call) => {
      calls.push(call);
    });
    const source = (): string => '/blog/[slug]';
    recordRoute(undefined, source);
    expect(calls).toEqual([[undefined, source]]);
  });

  it('a sink that throws never reaches the caller', () => {
    setRecordRouteSink(() => {
      throw new Error('sink failed');
    });
    expect(recordRoute({}, () => '/x') === undefined).toBe(true);
  });
});

describe('routeOf', () => {
  it('reads the source each time it is asked', () => {
    const request: { matched?: string } = {};
    const store = storeWith(() => request.matched);
    expect(routeOf(store)).toBeUndefined();
    request.matched = '/orders/:orderId';
    expect(routeOf(store)).toBe('/orders/:orderId');
  });

  it('gives no route without a store, or when the source throws or returns anything but text', () => {
    expect(routeOf(undefined)).toBeUndefined();
    const bad: unknown[] = ['', 42, null, { path: '/x' }, ['/x'], undefined];
    for (const value of bad) {
      expect(routeOf(storeWith(() => value as string))).toBeUndefined();
    }
    const failing = storeWith(() => {
      throw new Error('source failed');
    });
    expect(routeOf(failing)).toBeUndefined();
  });

  it('cuts a route at MAX_ROUTE_LENGTH characters', () => {
    const long = `/${'a'.repeat(1_000)}`;
    expect(MAX_ROUTE_LENGTH).toBe(256);
    expect(routeOf(storeWith(() => long))).toBe(long.slice(0, 256));
  });
});

describe('settleRoute', () => {
  it('replaces the source with its string and never calls the source again', () => {
    let calls = 0;
    const store: TraceStore = {
      traceId: 'a'.repeat(32),
      route: () => {
        calls += 1;
        return '/users/:id';
      },
    };
    expect(settleRoute(store)).toBe('/users/:id');
    expect(store.route).toBe('/users/:id');
    expect(settleRoute(store)).toBe('/users/:id');
    expect(calls).toBe(1);
  });

  it('drops a source that gives no route', () => {
    const store: TraceStore = { traceId: 'a'.repeat(32), route: () => undefined };
    expect(settleRoute(store)).toBeUndefined();
    expect(store.route).toBeUndefined();
  });
});
