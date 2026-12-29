export type LossCounters = { samples: number; spans: number; errors?: number };
export type HeaderRecord = {
  type: 'header';
  pid: number;
  commit?: string;
  commitIgnored?: number;
};
export type ErrorOrigin = 'uncaught' | 'rejection' | 'handled';
export type ErrorFrame = {
  file: string;
  line: number;
  column: number;
  function?: string;
  inApp?: boolean;
  path?: string;
  unmapped?: true;
};
export type ErrorRecord = {
  type: 'error';
  pid: number;
  timestamp: number;
  origin: ErrorOrigin;
  class: string;
  code?: string;
  message?: string;
  traceId?: string;
  frames: ErrorFrame[];
  commit?: string;
};
export type WindowError = Omit<ErrorRecord, 'type' | 'pid'> & {
  signature: string;
  signatureFlags?: string[];
};
export type WindowErrors = { count: number; items: WindowError[] };
export type Sample = {
  timestamp: number;
  pid?: number;
  suspendedMs?: number;
  eventLoop: { min: number; max: number; mean: number; p50: number; p99: number };
  memory: {
    heapUsed: number;
    heapTotal: number;
    rss: number;
    external: number;
    arrayBuffers: number;
  };
  heapSpaces?: unknown;
  gc: { count: number; totalPause: number; maxPause: number; kinds?: unknown };
  backpressure: { events: number; totalStall: number; maxStall: number; hotspots?: Hotspot[] };
  dropped?: LossCounters;
};
export type Hotspot = { site: string; events: number; totalStall: number; maxStall: number };
export type Window = {
  start: number;
  end: number;
  count: number;
  late: number;
  eventLoop: { max: number; p99: number; mean: number };
  memory: { heapUsedLast: number; heapUsedMax: number; rssLast: number; rssMax: number };
  gc: { count: number; totalPause: number; maxPause: number };
  backpressure: { events: number; totalStall: number; maxStall: number; hotspots?: Hotspot[] };
  dropped?: LossCounters;
  commit?: string;
  errors?: WindowErrors;
  suspended?: { count: number; totalMs: number };
};
export type Span = {
  type?: 'span';
  /** The writer's `process.pid`; a span from an older agent carries none. */
  pid?: number;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  method: string;
  path: string;
  statusCode: number;
  startTimeMs: number;
  durationNs: number;
  aborted?: true;
  commit?: string;
  /** Set only on the span of a request the app sent; its path is empty and `host` absent unless outboundTargets is on. */
  kind?: 'client';
  host?: string;
};
export type ThresholdAlert = {
  ruleId: string;
  metric: string;
  comparison: '>' | '>=';
  threshold: number;
  observed: number;
  windowStart: number;
  windowEnd: number;
  state: 'firing' | 'resolved';
};
/** Pharn Node Diagnostics 0.4+: an error signature seen on a commit and not on the previous one. */
export type NewSinceCommitAlert = {
  kind: 'new-since-commit';
  state: 'firing';
  signature: string;
  class: string;
  commit: string;
  previousCommit: string;
  requests: number;
  memory: 'persisted' | 'since-start';
  windowStart: number;
  windowEnd: number;
};
/** An edge of a rule run by `serve --rules`: its new findings (the last 10), none when resolved. */
export type RuleAlert = {
  kind: 'rule';
  state: 'firing' | 'resolved';
  ruleId: string;
  count: number;
  findings: { windowStart: number; message: string }[];
  windowStart: number;
  windowEnd: number;
};
export type Alert = ThresholdAlert | NewSinceCommitAlert | RuleAlert;
export type CommitMeasure = { commit: string; value: number; windows: number };
export type CommitComparison = {
  measure: 'eventLoop.p99' | 'heapAfterGc';
  verdict: 'regression' | 'no-regression' | 'not-enough-data';
  previous: CommitMeasure;
  current: CommitMeasure;
};
/** Pharn Node Diagnostics 0.4+ dashboard SSE `event: regression`; always advisory. */
export type CommitRegressionReport = { advisory: true; comparisons: CommitComparison[] };
export type NewSinceCommit = Pick<
  NewSinceCommitAlert,
  'signature' | 'class' | 'commit' | 'previousCommit' | 'requests' | 'memory'
>;
export type Event =
  | { event: 'header'; data: HeaderRecord }
  | { event: 'sample'; data: Sample }
  | { event: 'window'; data: Window }
  | { event: 'span'; data: Span }
  | { event: 'error'; data: ErrorRecord }
  | { event: 'alert'; data: Alert }
  | { event: 'regression'; data: CommitRegressionReport };
export type Quality = {
  invalidRecords: number;
  ignoredLogs: number;
  truncated: boolean;
  gaps: number;
  stalledSamples: number;
  stalledMs: number;
  suspendedSamples: number;
  suspendedMs: number;
  loss: {
    known: boolean;
    initial: LossCounters | null;
    delta: LossCounters;
    resets: number;
  };
};
export type CaptureManifest = {
  schemaVersion: 1;
  source: { kind: string; location: string };
  startedAt: string;
  endedAt: string;
  events: number;
  historyEvents: number;
  observedEvents: number;
  termination: string;
  quality: Quality;
  conditions?: Record<string, unknown>;
  intervalMs?: number;
};
export type IntervalSource = 'flag' | 'manifest' | 'conditions' | 'default';
export type Route = {
  method: string;
  path: string;
  count: number;
  p50Ns: number;
  p99Ns: number;
  maxNs: number;
  serverErrors: number;
};
export type ErrorSummary = {
  count: number;
  /** Errors byOrigin and classes describe; below count when windows listed only their first 10. */
  itemized: number;
  byOrigin: Record<ErrorOrigin, number>;
  /** Top 20 by count; past 1,000 distinct classes, later classes are counted as one (other). */
  classes: { class: string; count: number }[];
};
export type Summary = {
  schemaVersion: 1;
  command: 'summarize';
  source: string;
  period: { startMs: number | null; endMs: number | null; durationMs: number };
  counts: {
    samples: number;
    windows: number;
    spans: number;
    /** Those of `spans` that are requests the app sent; no request metric includes them. */
    clientSpans: number;
    alerts: number;
    headers: number;
    errors: number;
    regressions: number;
  };
  coverage: {
    format: 'samples' | 'windows' | null;
    samplingIntervalMs: number | null;
    samplingIntervalSource: IntervalSource | null;
    observedIntervalMs: number | null;
    sampleCount: number;
  };
  requests: {
    period: { startMs: number | null; endMs: number | null; durationMs: number };
    inPeriod: number;
    outsidePeriod: number;
    selection: 'fully-contained-in-runtime-period';
    routes: Route[];
    distinctRoutes: number;
    routesFolded: boolean;
  };
  /** shortenedValues counts values cut to 200 characters in this summary; it is not an evidence problem. */
  quality: Quality & {
    shortenedValues: number;
    /** Only when a capture manifest's events differs from the event envelopes summarize read. */
    eventCountMismatch?: { manifest: number; read: number };
  };
  metrics: Record<string, number | null>;
  memory: { first: Record<string, number> | null; last: Record<string, number> | null };
  hotspots: Hotspot[];
  commits: string[];
  /** Distinct pids of raw samples in order of first appearance, the first 100; a sample without one adds none. */
  pids: number[];
  /** The first 10 "new since this commit" alerts. */
  newSinceCommit: NewSinceCommit[];
  /** The last regression report's comparisons; null when none was seen. */
  regression: CommitComparison[] | null;
  errors: ErrorSummary;
  conditions: Record<string, unknown> | null;
};
export type Rule = {
  id: string;
  metric: string;
  comparison: '>' | '>=';
  threshold: number;
  forWindows?: number;
};
export type RuleResult =
  | { ok: true; findings: { windowStart: number; message: string }[] }
  | { ok: false; error: { code: string; message: string } };
export type Runner = {
  run(source: string, windows: readonly Window[]): Promise<RuleResult>;
  close(): Promise<void>;
};
export type AlertSink = {
  type: string;
  name?: string;
  failed: number;
  dropped: number;
  send(alert: Alert): Promise<void>;
  close(): Promise<void>;
};
export type CollectorListener = {
  window?(window: Window): void;
  alert?(alert: Alert): void;
  span?(span: Span): void;
  error?(error: ErrorRecord): void;
};
export type Collector = {
  windows: { snapshot(): Window[] };
  spans: { snapshot(): Span[] };
  alerts: { snapshot(): Alert[] };
  subscribe(listener: CollectorListener): () => void;
  consume(source: AsyncIterable<HeaderRecord | Sample | Span | ErrorRecord>): Promise<void>;
  close(): Promise<void>;
};
export type IgnoredReason = 'foreign' | 'malformed' | 'other-process';
export type CollectorModule = {
  createCollector(options: {
    windowMs: number;
    capacity: number;
    alerts?: Rule[];
    sinks?: AlertSink[];
    onSinkError?: (error: Error) => void;
    onIgnored?: (record: unknown, reason: IgnoredReason) => void;
  }): Collector;
  createFileSink(options: {
    path: string;
    name?: string;
    onError?: (error: Error) => void;
  }): AlertSink;
  createWebhookSink(options: {
    url: string;
    name?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    retries?: number;
    backoffMs?: number;
    maxInFlight?: number;
    closeTimeoutMs?: number;
    onError?: (error: Error) => void;
  }): AlertSink;
  createAlertEvaluator(rules: Rule[]): import('node:stream').Transform;
};
export type DashboardModule = {
  createDashboardServer(options: {
    collector: Collector;
    host: string;
    port: number;
    token?: string;
    allowedHosts?: string[];
  }): Promise<{ url: string; close(): Promise<void> }>;
};
export type AnalyzerModule = {
  summarizeHeapSnapshot(path: string): Promise<unknown>;
  diffHeapSnapshots(before: string, after: string): Promise<unknown>;
};
export type PluginModule = {
  createPluginRunner(): Runner;
  loadRulesDirectory(
    path: string,
  ): Promise<
    | { ok: true; rules: { id: string; source: string }[]; failures: unknown[] }
    | { ok: false; error: { code: string; message: string } }
  >;
  runRules(
    runner: Runner,
    rules: { id: string; source: string }[],
    windows: Window[],
  ): Promise<Record<string, RuleResult>>;
};
