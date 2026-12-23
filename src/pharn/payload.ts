import type { ErrorFrame, ErrorOrigin, ErrorRecord } from '../agent/error-record.js';
import type { CommitRequests } from '../collector/commit-requests.js';
import { errorSignature } from '../collector/error-signature.js';
import { looksLikeSecret } from '../shared/looks-like-secret.js';
import { SDK_NAME, SDK_VERSION } from '../shared/sdk.js';

// The one payload builder of the pharn.dev link (decision 0001, point 5): the collector listener
// and an in-process sender both build their body here. Every field is copied by name from an
// allow-list; nothing is built by removing fields from a larger object. The body is
// docs/schema/production-errors.v1.json or, when schema version 2 is selected,
// production-errors.v2.json; the patterns below are in both, verbatim.

/** The error-record fields a payload group copies, by name. Everything else is never sent. */
export const SENT_ERROR_FIELDS = ['class', 'code', 'origin', 'frames', 'commit'] as const;

/** The frame fields an in-app frame copies, by name. `file` (absolute) is never sent. */
export const SENT_FRAME_FIELDS = [
  'path',
  'line',
  'column',
  'function',
  'inApp',
  'unmapped',
] as const;

/** Most groups in one request; the schema's `groups.maxItems`. */
export const MAX_PAYLOAD_GROUPS = 100;

/** Most commits one request carries request counts for; the schema's `traffic.maxItems`. */
export const MAX_PAYLOAD_COMMITS = 100;

/** Most frames a group carries, innermost first; the schema's `frames.maxItems`. */
export const MAX_PAYLOAD_FRAMES = 10;

/** The schema's patterns, as its JSON holds them. */
export const SCHEMA_PATTERNS = {
  runtimeVersion: String.raw`^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$`,
  signature: '^v1:[0-9a-f]{64}$',
  class: '^[A-Za-z_$][A-Za-z0-9_$]{0,127}$',
  code: '^[A-Za-z0-9_]{1,64}$',
  commit: '^[0-9a-f]{7,40}$',
  functionName: String.raw`^[A-Za-z0-9_$.#<>\[\] ]{1,256}$`,
  path: String.raw`^(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?:@?[A-Za-z0-9_.+()\[\]~-]+\/)*@?[A-Za-z0-9_.+()\[\]~-]+$`,
} as const;

const MAX_PATH_LENGTH = 512;
const MAX_POSITION = 999_999_999;

const PATTERNS = {
  runtimeVersion: new RegExp(SCHEMA_PATTERNS.runtimeVersion, 'u'),
  signature: new RegExp(SCHEMA_PATTERNS.signature, 'u'),
  class: new RegExp(SCHEMA_PATTERNS.class, 'u'),
  code: new RegExp(SCHEMA_PATTERNS.code, 'u'),
  commit: new RegExp(SCHEMA_PATTERNS.commit, 'u'),
  functionName: new RegExp(SCHEMA_PATTERNS.functionName, 'u'),
  path: new RegExp(SCHEMA_PATTERNS.path, 'u'),
};

/** A frame as sent: an in-app frame with its source position, or any other with its name only. */
export type PharnPayloadFrame =
  | {
      inApp: true;
      path: string;
      line: number;
      column: number;
      function?: string;
      unmapped?: true;
    }
  | { inApp: false; function?: string };

/** One group as sent. */
export type PharnPayloadGroup = {
  signature: string;
  class: string;
  code?: string;
  origin: ErrorOrigin;
  frames: PharnPayloadFrame[];
  commit?: string;
  count: number;
  firstSeen: number;
  lastSeen: number;
};

/**
 * One commit's requests in the interval, as sent: counts only. `lowerBound` is present when the
 * agent dropped spans (`dropped` above 0): the commit served at least `requests` requests.
 */
export type PharnPayloadTraffic = {
  commit?: string;
  requests: number;
  dropped: number;
  lowerBound?: true;
};

/**
 * The request body, `production-errors.v1.json`. `groups` may be empty when `traffic` is present:
 * a commit that served requests and raised no error is still reported. `traffic` is absent when
 * the interval has no request data (a process that serves no HTTP), never a list of zeros.
 */
export type PharnPayload = {
  schemaVersion: 1;
  runtime: { name: 'node'; version: string };
  groups: PharnPayloadGroup[];
  traffic?: PharnPayloadTraffic[];
};

/** The versions of the body a sender can be set to. */
export type PharnSchemaVersion = 1 | 2;

/**
 * The request body, `production-errors.v2.json`: version 1's groups and traffic, unchanged, plus
 * what a receiver needs to drop a repeated request and to tell who sent it.
 */
export type PharnPayloadV2 = Pick<PharnPayload, 'groups' | 'traffic'> & {
  schemaVersion: 2;
  /** 32 random hex characters: the same on every attempt to send this body, and on no other body. */
  batchId: string;
  /** This package's name and version. */
  sdk: { name: string; version: string };
  /** The app's runtime; `version` is absent when the sender does not know it. */
  runtime: { name: 'node'; version?: string };
};

/** One commit's requests to send, as the collector counts them. */
export type PharnTrafficInput = CommitRequests;

/** What the builder reads from an error: the fields of an error record it may send. */
export type PharnError = Pick<ErrorRecord, 'class' | 'origin' | 'frames'> &
  Partial<Pick<ErrorRecord, 'code' | 'commit'>>;

/** One group to send: an error of the group (its fields are sent) and how many it holds. */
export type PharnGroupInput = {
  error: PharnError;
  count: number;
  /** Epoch ms of the group's earliest and latest error. */
  firstSeen: number;
  lastSeen: number;
};

function isCount(value: number, min: number): boolean {
  return Number.isSafeInteger(value) && value >= min;
}

function isPosition(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_POSITION
  );
}

/**
 * `name` when it fits the function-name grammar and does not look like a secret, else undefined (the
 * frame is sent without it).
 */
function functionName(name: string | undefined): string | undefined {
  return name !== undefined && PATTERNS.functionName.test(name) && !looksLikeSecret(name)
    ? name
    : undefined;
}

/**
 * The frame as sent. An in-app frame (`inApp: true`) whose `path` fits the path grammar keeps its
 * path, line, column, name and `unmapped` flag. Every other frame — a dependency, Node's own code,
 * a frame that was not symbolized, or an in-app frame whose path is outside the grammar — is sent
 * as `inApp: false` with its name only: never a `file`, which is absolute.
 */
export function toPayloadFrame(frame: ErrorFrame): PharnPayloadFrame {
  const name = functionName(frame.function);
  const { path } = frame;
  if (
    frame.inApp === true &&
    typeof path === 'string' &&
    path.length <= MAX_PATH_LENGTH &&
    PATTERNS.path.test(path) &&
    isPosition(frame.line) &&
    isPosition(frame.column)
  ) {
    return {
      inApp: true,
      path,
      line: frame.line,
      column: frame.column,
      ...(name === undefined ? {} : { function: name }),
      ...(frame.unmapped === true ? { unmapped: true as const } : {}),
    };
  }
  return { inApp: false, ...(name === undefined ? {} : { function: name }) };
}

/**
 * The group as sent, or undefined when it cannot be sent: a class outside the class grammar or
 * shaped like a secret, an unknown origin, or a count or timestamp that is not a safe integer. A code
 * or commit outside its grammar, or a code shaped like a secret, is left out; frames past MAX_PAYLOAD_FRAMES are not sent.
 */
export function toPayloadGroup(input: PharnGroupInput): PharnPayloadGroup | undefined {
  const { error, count, firstSeen, lastSeen } = input;
  const signature = errorSignature(error).signature;
  if (
    !PATTERNS.class.test(error.class) ||
    looksLikeSecret(error.class) ||
    !PATTERNS.signature.test(signature) ||
    (error.origin !== 'uncaught' && error.origin !== 'rejection' && error.origin !== 'handled') ||
    !isCount(count, 1) ||
    !isCount(firstSeen, 0) ||
    !isCount(lastSeen, firstSeen)
  ) {
    return undefined;
  }
  const { code, commit } = error;
  return {
    signature,
    class: error.class,
    ...(code !== undefined && PATTERNS.code.test(code) && !looksLikeSecret(code) ? { code } : {}),
    origin: error.origin,
    frames: error.frames.slice(0, MAX_PAYLOAD_FRAMES).map(toPayloadFrame),
    ...(commit !== undefined && PATTERNS.commit.test(commit) ? { commit } : {}),
    count,
    firstSeen,
    lastSeen,
  };
}

/**
 * The commit's requests as sent, or undefined when they cannot be sent: a count that is not a safe
 * integer of at least 0, both counts 0, or a commit outside the commit grammar (left out rather
 * than merged into the requests of a process that named no commit).
 */
export function toPayloadTraffic(input: PharnTrafficInput): PharnPayloadTraffic | undefined {
  const { commit, requests, dropped } = input;
  if (
    !isCount(requests, 0) ||
    !isCount(dropped, 0) ||
    requests + dropped === 0 ||
    (commit !== undefined && !PATTERNS.commit.test(commit))
  ) {
    return undefined;
  }
  return {
    ...(commit === undefined ? {} : { commit }),
    requests,
    dropped,
    ...(dropped > 0 ? { lowerBound: true as const } : {}),
  };
}

/** This process's runtime: `node` and its version. */
export function currentRuntime(): PharnPayload['runtime'] {
  return { name: 'node', version: process.versions.node };
}

/**
 * What both versions of the body carry: each group through the allow-list, at most
 * MAX_PAYLOAD_GROUPS (the first ones), and each commit's requests, at most MAX_PAYLOAD_COMMITS.
 * Groups and commits that cannot be sent are left out; undefined when neither is left.
 */
function payloadContent(
  groups: readonly PharnGroupInput[],
  traffic: readonly PharnTrafficInput[],
): Pick<PharnPayload, 'groups' | 'traffic'> | undefined {
  const sent: PharnPayloadGroup[] = [];
  for (const input of groups) {
    if (sent.length === MAX_PAYLOAD_GROUPS) break;
    const group = toPayloadGroup(input);
    if (group !== undefined) sent.push(group);
  }
  const commits: PharnPayloadTraffic[] = [];
  for (const input of traffic) {
    if (commits.length === MAX_PAYLOAD_COMMITS) break;
    const commit = toPayloadTraffic(input);
    if (commit !== undefined) commits.push(commit);
  }
  if (sent.length === 0 && commits.length === 0) return undefined;
  return { groups: sent, ...(commits.length === 0 ? {} : { traffic: commits }) };
}

/**
 * The version 1 body for `groups` and `traffic`, with the runtime once. Undefined when no group and
 * no commit's requests can be sent, or when `runtime.version` is not major.minor.patch.
 */
export function buildPharnPayload(
  groups: readonly PharnGroupInput[],
  runtime: PharnPayload['runtime'] = currentRuntime(),
  traffic: readonly PharnTrafficInput[] = [],
): PharnPayload | undefined {
  if (runtime.name !== 'node' || !PATTERNS.runtimeVersion.test(runtime.version)) {
    return undefined;
  }
  const content = payloadContent(groups, traffic);
  return content === undefined
    ? undefined
    : {
        schemaVersion: 1,
        runtime: { name: 'node', version: runtime.version },
        ...content,
      };
}

/**
 * The version 2 body for the same input. `nodeVersion` is the app's, left out when it is unknown or
 * not major.minor.patch: never replaced by this process's. Undefined when nothing can be sent.
 */
export function buildPharnPayloadV2(
  groups: readonly PharnGroupInput[],
  batchId: string,
  nodeVersion: string | undefined,
  traffic: readonly PharnTrafficInput[] = [],
): PharnPayloadV2 | undefined {
  const content = payloadContent(groups, traffic);
  if (content === undefined) return undefined;
  const known = nodeVersion !== undefined && PATTERNS.runtimeVersion.test(nodeVersion);
  return {
    schemaVersion: 2,
    batchId,
    sdk: { name: SDK_NAME, version: SDK_VERSION },
    runtime: { name: 'node', ...(known ? { version: nodeVersion } : {}) },
    ...content,
  };
}

/**
 * The schema version a setting names: 1 when it is unset or empty. Throws a RangeError for anything
 * but 1 and 2, naming the option.
 */
export function schemaVersionOf(value: string | number | undefined): PharnSchemaVersion {
  const version = value === undefined || value === '' ? 1 : Number(value);
  if (version === 1 || version === 2) return version;
  throw new RangeError('pharn: schemaVersion must be 1 or 2');
}
