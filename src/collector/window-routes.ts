/** Route templates one window lists. A span of a new template past the cap counts in `dropped` only. */
export const MAX_WINDOW_ROUTES = 64;

/** Durations one template keeps per window: its first ones, which `medianNs` is taken over. */
export const MAX_ROUTE_DURATIONS = 256;

/**
 * Longest template a window lists, in UTF-16 code units: the agent's own cut. A longer one is not
 * agent output; its span counts in `dropped`, because two cut templates could read the same.
 */
export const MAX_WINDOW_ROUTE_LENGTH = 256;

/**
 * Request time by route template over a window's spans. `count` is every span of the template,
 * `medianNs` the lower median duration of its first MAX_ROUTE_DURATIONS. `dropped` is how many spans
 * with a template are credited to none. All integers.
 */
export type WindowRoutes = {
  dropped: number;
  items: { route: string; count: number; medianNs: number }[];
};

/** The open, mutable tally; `routes` holds at most MAX_WINDOW_ROUTES entries. */
export type RouteTally = {
  dropped: number;
  routes: Map<string, { count: number; durations: number[] }>;
};

function increment(n: number): number {
  return n >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : n + 1;
}

/** The lower median of integers (never an average), or 0 for none. Sorts `values` in place. */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  return values[Math.floor((values.length - 1) / 2)] ?? 0;
}

export function openRoutes(): RouteTally {
  return { dropped: 0, routes: new Map() };
}

export function addRouteSpan(tally: RouteTally, route: string, durationNs: number): void {
  const known = tally.routes.get(route);
  if (known !== undefined) {
    known.count = increment(known.count);
    if (known.durations.length < MAX_ROUTE_DURATIONS) {
      known.durations.push(durationNs);
    }
  } else if (tally.routes.size < MAX_WINDOW_ROUTES && route.length <= MAX_WINDOW_ROUTE_LENGTH) {
    tally.routes.set(route, { count: 1, durations: [durationNs] });
  } else {
    tally.dropped = increment(tally.dropped);
  }
}

/** The tally as a window lists it, templates in the order they were first seen. */
export function closeRoutes(tally: RouteTally): WindowRoutes {
  const items = [...tally.routes.entries()].map(([route, { count, durations }]) => ({
    route,
    count,
    medianNs: median(durations),
  }));
  return { dropped: tally.dropped, items };
}
