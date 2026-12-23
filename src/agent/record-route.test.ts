import { afterEach, describe, expect, it } from 'vitest';
import {
  currentRoute,
  MAX_ROUTE_LENGTH,
  runWithTrace,
  setCurrentRoute,
  settleRoute,
  type RouteSource,
  type TraceStore,
} from './context.js';
import { recordRoute, setRecordRouteSink } from './record-route.js';

afterEach(() => {
  setRecordRouteSink(undefined);
});

/** The route the current trace shows after `source` is recorded in a fresh trace. */
function routeOf(source: RouteSource): string | undefined {
  return runWithTrace(() => {
    recordRoute(source);
    return currentRoute();
  });
}

describe('recordRoute', () => {
  it('does nothing without a running agent, and stops doing anything once the sink is removed', () => {
    expect(routeOf(() => '/users/:id')).toBeUndefined();
    setRecordRouteSink(setCurrentRoute);
    expect(routeOf(() => '/users/:id')).toBe('/users/:id');
    setRecordRouteSink(undefined);
    expect(routeOf(() => '/users/:id')).toBeUndefined();
  });

  it('does nothing outside a trace', () => {
    setRecordRouteSink(setCurrentRoute);
    recordRoute(() => '/users/:id');
    expect(currentRoute()).toBeUndefined();
    expect(runWithTrace(() => currentRoute())).toBeUndefined();
  });

  it('a sink that throws never reaches the caller', () => {
    setRecordRouteSink(() => {
      throw new Error('sink failed');
    });
    expect(recordRoute(() => '/x') === undefined).toBe(true);
  });

  it('reads the source when the route is needed, not when it is recorded', () => {
    setRecordRouteSink(setCurrentRoute);
    runWithTrace(() => {
      const request: { matched?: string } = {};
      recordRoute(() => request.matched);
      expect(currentRoute()).toBeUndefined();
      request.matched = '/orders/:orderId';
      expect(currentRoute()).toBe('/orders/:orderId');
    });
  });

  it('a source that throws, or returns an empty string or something else, gives no route', () => {
    setRecordRouteSink(setCurrentRoute);
    const bad: unknown[] = ['', 42, null, { path: '/x' }, ['/x'], undefined];
    for (const value of bad) {
      expect(routeOf(() => value as string)).toBeUndefined();
    }
    expect(
      routeOf(() => {
        throw new Error('source failed');
      }),
    ).toBeUndefined();
  });

  it('cuts a route at MAX_ROUTE_LENGTH characters', () => {
    setRecordRouteSink(setCurrentRoute);
    const long = `/${'a'.repeat(1_000)}`;
    expect(MAX_ROUTE_LENGTH).toBe(256);
    expect(routeOf(() => long)).toBe(long.slice(0, 256));
  });

  it('traces in progress at the same time keep their own route', async () => {
    setRecordRouteSink(setCurrentRoute);
    const seen = await Promise.all(
      ['/a/:id', '/b/:id', '/c/:id'].map((route) =>
        runWithTrace(async () => {
          recordRoute(() => route);
          await new Promise((resolve) => setImmediate(resolve));
          return currentRoute();
        }),
      ),
    );
    expect(seen).toEqual(['/a/:id', '/b/:id', '/c/:id']);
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
