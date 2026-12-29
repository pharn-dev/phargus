import { describe, expect, it } from 'vitest';
import { buildErrorRecord, type ErrorFrame, type ErrorRecord } from '../agent/error-record.js';
import { errorSignature } from '../collector/error-signature.js';
import { SDK_VERSION } from '../shared/sdk.js';
import { readSchema, schemaErrors } from './fixtures/intake.js';
import {
  buildPharnPayload as buildV1,
  buildPharnPayloadV2,
  MAX_PAYLOAD_COMMITS,
  SCHEMA_PATTERNS,
  SENT_ERROR_FIELDS,
  SENT_FRAME_FIELDS,
  toPayloadFrame,
} from './payload.js';

// CORE-524: the payload is built from an allow-list (decision 0001, point 3), and it is the schema
// docs/schema/production-errors.v1.json, which pharn-app validates against (CORE-501).

const COMMIT = '0123456789abcdef0123456789abcdef01234567';

/** Error-record fields the decision lists as never sent. */
const NEVER_SENT_ERROR_FIELDS = [
  'type',
  'pid',
  'timestamp',
  'causes',
  'message',
  'traceId',
  'route',
];
/** Frame fields never sent: `file` is absolute. */
const NEVER_SENT_FRAME_FIELDS = ['file'];
/** The fields a group adds to the allow-listed error fields. */
const GROUP_FIELDS = ['signature', 'count', 'firstSeen', 'lastSeen'];

const IN_APP_FRAME = {
  file: '/srv/app/src/routes/users.ts',
  line: 12,
  column: 7,
  function: 'loadUser',
  inApp: true,
  path: 'src/routes/users.ts',
  unmapped: true,
} satisfies Required<ErrorFrame>;

/** Every field of an error record, plus one the type does not have. */
const EVERY_FIELD = {
  type: 'error',
  pid: 4242,
  timestamp: 1_800_000_000_000,
  origin: 'handled',
  class: 'TypeError',
  causes: ['DatabaseError'],
  code: 'ERR_USER',
  message: 'user alice@example.com not found',
  traceId: '0123456789abcdef0123456789abcdef',
  route: '/users/:id',
  frames: [{ ...IN_APP_FRAME, extra: 'not on the type' } as ErrorFrame],
  commit: COMMIT,
  extra: 'not on the type',
} satisfies Required<ErrorRecord> & { extra: string };

const BATCH_ID = '0123456789abcdef0123456789abcdef';

/**
 * The version 1 body, once version 2 of the same input was checked: it fits its own schema and
 * carries the same groups and traffic. So every payload this file builds is checked in both.
 */
function buildPharnPayload(...input: Parameters<typeof buildV1>): ReturnType<typeof buildV1> {
  const [groups, runtime, traffic] = input;
  const v1 = buildV1(...input);
  const v2 = buildPharnPayloadV2(groups, BATCH_ID, runtime?.version, traffic);
  expect([v2?.groups, v2?.traffic]).toEqual([v1?.groups, v1?.traffic]);
  if (v2 !== undefined) expect(schemaErrors(v2, 2)).toEqual([]);
  return v1;
}

function group(error: ErrorRecord, count = 1) {
  return { error, count, firstSeen: error.timestamp, lastSeen: error.timestamp + count };
}

describe('the pharn.dev payload is built from an allow-list', () => {
  it('classifies every field of the error record and its frames as sent or never sent', () => {
    // A field added to ErrorRecord or ErrorFrame fails the `satisfies Required<…>` above until it
    // is added to the fixture, and then fails here until it is classified.
    const recordKeys = Object.keys(EVERY_FIELD).filter((key) => key !== 'extra');
    expect([...recordKeys].sort()).toEqual(
      [...SENT_ERROR_FIELDS, ...NEVER_SENT_ERROR_FIELDS].sort(),
    );
    expect(Object.keys(IN_APP_FRAME).sort()).toEqual(
      [...SENT_FRAME_FIELDS, ...NEVER_SENT_FRAME_FIELDS].sort(),
    );
  });

  it("a group's keys are exactly the allow-list, whatever else the record holds", () => {
    const payload = buildPharnPayload([group(EVERY_FIELD as unknown as ErrorRecord, 3)], {
      name: 'node',
      version: '22.18.0',
    });
    expect(Object.keys(payload ?? {}).sort()).toEqual(['groups', 'runtime', 'schemaVersion']);
    const sent = payload?.groups[0];
    expect(Object.keys(sent ?? {}).sort()).toEqual([...SENT_ERROR_FIELDS, ...GROUP_FIELDS].sort());
    expect(Object.keys(sent?.frames[0] ?? {}).sort()).toEqual([...SENT_FRAME_FIELDS].sort());
    expect(sent).toEqual({
      signature: errorSignature(EVERY_FIELD).signature,
      class: 'TypeError',
      code: 'ERR_USER',
      origin: 'handled',
      frames: [
        {
          inApp: true,
          path: 'src/routes/users.ts',
          line: 12,
          column: 7,
          function: 'loadUser',
          unmapped: true,
        },
      ],
      commit: COMMIT,
      count: 3,
      firstSeen: 1_800_000_000_000,
      lastSeen: 1_800_000_000_003,
    });
    expect(schemaErrors(payload)).toEqual([]);
  });

  it('sends a frame that is not in-app with its function name only, never a file or path', () => {
    expect(
      toPayloadFrame({
        file: '/srv/app/node_modules/pg/lib/client.js',
        line: 1,
        column: 2,
        function: 'Client.query',
        inApp: false,
      }),
    ).toEqual({ inApp: false, function: 'Client.query' });
    // Not symbolized: no inApp at all.
    expect(toPayloadFrame({ file: '/srv/app/dist/app.js', line: 3, column: 4 })).toEqual({
      inApp: false,
    });
    expect(toPayloadFrame({ file: 'node:internal/timers', line: 3, column: 4 })).toEqual({
      inApp: false,
    });
  });

  // CORE-1130: class, code and function names are the free text the allow-list lets through. The
  // values are built here so no secret scanner reads them as credentials.
  it.each([
    ['a prefixed token', ['ghp', 'aB3d'.repeat(9)].join('_')],
    ['a hex digest', '9f86d081'.repeat(4)],
    ['an email address', 'alice@example.com'],
    ['a path', '/srv/app/customers.db'],
  ])('does not send %s as a class, code or function name', (_, planted) => {
    const errorOf = (fields: Partial<ErrorRecord>) =>
      buildPharnPayload([group({ ...EVERY_FIELD, ...fields } as ErrorRecord)]);
    expect(errorOf({ class: planted })).toBeUndefined();
    expect(errorOf({ code: planted })?.groups[0]).not.toHaveProperty('code');
    for (const inApp of [true, false]) {
      const named = errorOf({
        frames: [{ ...IN_APP_FRAME, inApp, function: `Object.${planted}` }],
      });
      expect(named?.groups[0]?.frames[0]).not.toHaveProperty('function');
      expect(JSON.stringify(named)).not.toContain(planted);
    }
  });

  it('sends long names that are words, and cannot tell a short secret from a name', () => {
    for (const name of [
      'PrismaClientKnownRequestError',
      'OAuth2AuthenticationError',
      'Base64ToUtf8ConversionError',
      'Http2ToHttp1DowngradeError',
      'S3MultipartUploadV2Error',
      'X509CertificateV3ParserError',
      'convertUtf8ToUtf16String',
      'ERR_HTTP2_STREAM_ERROR',
      'P2002',
      'hunter2',
    ]) {
      const sent = buildPharnPayload([
        group({
          ...EVERY_FIELD,
          class: name,
          code: name,
          frames: [{ ...IN_APP_FRAME, function: name }],
        }),
      ])?.groups[0];
      expect(sent).toMatchObject({ class: name, code: name, frames: [{ function: name }] });
    }
  });

  it('a fixture error with a message, a request path and a local variable sends none of the three', () => {
    function handleRequest(requestPath: string): Error {
      const sessionSecret = 'hunter2-session-secret';
      return new Error(`cannot load ${requestPath} with ${sessionSecret}`);
    }
    const thrown = handleRequest('/users/42?token=abc123');
    const record = buildErrorRecord(thrown, {
      origin: 'handled',
      pid: 1,
      timestamp: Date.now(),
      traceId: '0123456789abcdef0123456789abcdef',
      includeMessage: true,
    });
    // The record keeps the message locally (PHARN_NODE_DIAGNOSTICS_ERROR_MESSAGES=1); the payload never does.
    expect(record.message).toContain('/users/42');
    const symbolized = {
      ...record,
      frames: record.frames.map((frame, index) =>
        index === 0
          ? { ...frame, inApp: true, path: 'src/pharn/pharn-payload.test.ts' }
          : { ...frame, inApp: false },
      ),
    };
    const payload = buildPharnPayload([group(symbolized)]);
    const body = JSON.stringify(payload);
    for (const secret of ['cannot load', '/users/42', 'token=abc123', 'hunter2-session-secret']) {
      expect(body).not.toContain(secret);
    }
    expect(body).not.toContain(thrown.stack?.split('\n')[1]?.trim() ?? 'unreachable');
    expect(body).not.toContain(process.cwd());
    expect(payload?.groups[0]?.frames[0]).toMatchObject({
      inApp: true,
      path: 'src/pharn/pharn-payload.test.ts',
      function: 'handleRequest',
    });
    expect(schemaErrors(payload)).toEqual([]);
  });

  it('leaves out what the schema would refuse instead of sending it', () => {
    const payload = buildPharnPayload([
      group({
        ...(EVERY_FIELD as unknown as ErrorRecord),
        code: 'has space',
        commit: 'not-a-sha',
        frames: [
          { ...IN_APP_FRAME, path: '../outside.ts' },
          { ...IN_APP_FRAME, path: '/abs/file.ts' },
          { ...IN_APP_FRAME, path: 'C:\\app\\x.ts' },
          { ...IN_APP_FRAME, path: 'a/./b.ts' },
          { ...IN_APP_FRAME, path: 'mail/alice@example.com' },
          { ...IN_APP_FRAME, function: 'see https://evil.example/x' },
          { ...IN_APP_FRAME, path: 'app/(shop)/[id]/@modal/page.tsx' },
        ],
      }),
      group({ ...(EVERY_FIELD as unknown as ErrorRecord), class: 'Ünicode' }),
    ]);
    const sent = payload?.groups ?? [];
    expect(sent).toHaveLength(1);
    expect(sent[0]?.code).toBeUndefined();
    expect(sent[0]?.commit).toBeUndefined();
    expect(sent[0]?.frames.slice(0, 5)).toEqual(
      Array.from({ length: 5 }, () => ({ inApp: false, function: 'loadUser' })),
    );
    expect(sent[0]?.frames[5]).not.toHaveProperty('function');
    expect(sent[0]?.frames[6]).toMatchObject({ path: 'app/(shop)/[id]/@modal/page.tsx' });
    expect(schemaErrors(payload)).toEqual([]);
    expect(
      buildPharnPayload([group({ ...(EVERY_FIELD as unknown as ErrorRecord), class: '' })]),
    ).toBe(undefined);
  });
});

describe("the payload's per-commit request counts (CORE-527)", () => {
  const RUNTIME = { name: 'node', version: '22.18.0' } as const;

  it('sends counts only, marks a count with dropped spans as a lower bound, and validates', () => {
    const payload = buildPharnPayload([], RUNTIME, [
      { commit: COMMIT, requests: 1000, dropped: 0 },
      { commit: 'abcdef0', requests: 64, dropped: 136 },
      { requests: 3, dropped: 0 },
    ]);
    expect(payload).toEqual({
      schemaVersion: 1,
      runtime: RUNTIME,
      groups: [],
      traffic: [
        { commit: COMMIT, requests: 1000, dropped: 0 },
        { commit: 'abcdef0', requests: 64, dropped: 136, lowerBound: true },
        { requests: 3, dropped: 0 },
      ],
    });
    expect(schemaErrors(payload)).toEqual([]);
  });

  it('leaves out a commit with no counts, a count that is not a safe integer and a commit outside the grammar', () => {
    const bad = [
      { commit: COMMIT, requests: 0, dropped: 0 },
      { commit: COMMIT, requests: -1, dropped: 0 },
      { commit: COMMIT, requests: 1.5, dropped: 0 },
      { commit: COMMIT, requests: 1, dropped: Number.MAX_SAFE_INTEGER + 2 },
      { commit: 'NOT-A-SHA', requests: 1, dropped: 0 },
    ];
    expect(buildPharnPayload([], RUNTIME, bad)).toBe(undefined);
    const withGroup = buildPharnPayload(
      [group(EVERY_FIELD as unknown as ErrorRecord)],
      RUNTIME,
      bad,
    );
    expect(withGroup?.groups).toHaveLength(1);
    expect(withGroup).not.toHaveProperty('traffic');
  });

  it(`carries at most ${String(MAX_PAYLOAD_COMMITS)} commits, the schema's maxItems`, () => {
    const many = Array.from({ length: MAX_PAYLOAD_COMMITS + 1 }, (_, n) => ({
      commit: n.toString(16).padStart(7, '0'),
      requests: 1,
      dropped: 0,
    }));
    const payload = buildPharnPayload([], RUNTIME, many);
    expect(payload?.traffic).toHaveLength(MAX_PAYLOAD_COMMITS);
    expect(schemaErrors(payload)).toEqual([]);
    expect(schemaErrors({ ...payload, traffic: many })).not.toEqual([]);
  });

  it('the schema refuses a path, a method, a status, a negative count and an empty list', () => {
    const payload = buildPharnPayload([], RUNTIME, [{ commit: COMMIT, requests: 2, dropped: 0 }]);
    const entry = payload?.traffic?.[0];
    for (const extra of [{ path: '/users' }, { method: 'GET' }, { statusCode: 200 }]) {
      expect(schemaErrors({ ...payload, traffic: [{ ...entry, ...extra }] })).not.toEqual([]);
    }
    expect(schemaErrors({ ...payload, traffic: [{ ...entry, requests: -1 }] })).not.toEqual([]);
    expect(schemaErrors({ ...payload, traffic: [{ ...entry, lowerBound: false }] })).not.toEqual(
      [],
    );
    expect(schemaErrors({ ...payload, traffic: [] })).not.toEqual([]);
  });
});

describe('the version 2 body (CORE-1129)', () => {
  const v2 = buildPharnPayloadV2(
    [group(EVERY_FIELD as unknown as ErrorRecord)],
    BATCH_ID,
    '22.18.0',
    [{ commit: COMMIT, requests: 2, dropped: 0 }],
  );

  it('adds the batch id and the client to version 1, and nothing else', () => {
    expect(Object.keys(v2 ?? {}).sort()).toEqual([
      'batchId',
      'groups',
      'runtime',
      'schemaVersion',
      'sdk',
      'traffic',
    ]);
    expect(v2).toMatchObject({
      schemaVersion: 2,
      batchId: BATCH_ID,
      sdk: { name: 'pharn-node-diagnostics', version: SDK_VERSION },
      runtime: { name: 'node', version: '22.18.0' },
    });
  });

  it('neither version names the causes of an error (CORE-1127)', () => {
    const v1 = buildV1([group(EVERY_FIELD as unknown as ErrorRecord)]);
    for (const body of [v1, v2]) {
      const json = JSON.stringify(body);
      expect(json).toContain('"class":"TypeError"');
      expect(json).not.toContain('"causes"');
      expect(json).not.toContain('DatabaseError');
    }
  });

  it('leaves out a Node.js version that is unknown or not three numbers', () => {
    for (const version of [undefined, '', 'v22.18.0', '25.0.0-nightly20260101']) {
      const body = buildPharnPayloadV2(
        [group(EVERY_FIELD as unknown as ErrorRecord)],
        BATCH_ID,
        version,
      );
      expect(body?.runtime).toEqual({ name: 'node' });
      expect(schemaErrors(body, 2)).toEqual([]);
    }
  });

  it('the schema refuses a missing or malformed batch id, client or version, and an unknown field', () => {
    expect(schemaErrors(v2, 2)).toEqual([]);
    const without = { ...v2 } as Record<string, unknown>;
    delete without['batchId'];
    for (const bad of [
      without,
      { ...v2, batchId: BATCH_ID.toUpperCase().replace('0', 'A') },
      { ...v2, batchId: 'alice@example.com' },
      { ...v2, sdk: { name: 'pharn-node-diagnostics' } },
      { ...v2, sdk: { name: 'has space', version: '1.2.3' } },
      { ...v2, sdk: { name: 'pharn-node-diagnostics', version: '1.2.3', host: 'web-1' } },
      { ...v2, runtime: { name: 'node', version: 'v22.18.0' } },
      { ...v2, host: 'web-1' },
      { ...v2, schemaVersion: 1 },
    ]) {
      expect(schemaErrors(bad, 2), JSON.stringify(bad).slice(0, 120)).not.toEqual([]);
    }
  });
});

describe.each([1, 2] as const)('docs/schema/production-errors.v%i.json', (version) => {
  type Node = Record<string, unknown>;
  const schema = readSchema(version);
  const defs = schema['$defs'] as Record<string, Node>;
  const groupProps = defs['group']?.['properties'] as Record<string, Node>;
  const [inAppFrame] = defs['frame']?.['oneOf'] as Node[];
  const inAppProps = inAppFrame?.['properties'] as Record<string, Node>;
  const runtime = (schema['properties'] as Record<string, Node>)['runtime'] as Node;

  it("holds the builder's patterns, verbatim", () => {
    expect({
      runtimeVersion: (runtime['properties'] as Record<string, Node>)['version']?.['pattern'],
      signature: groupProps['signature']?.['pattern'],
      class: groupProps['class']?.['pattern'],
      code: groupProps['code']?.['pattern'],
      commit: groupProps['commit']?.['pattern'],
      functionName: defs['functionName']?.['pattern'],
      path: inAppProps['path']?.['pattern'],
    }).toEqual(SCHEMA_PATTERNS);
    const trafficProps = defs['traffic']?.['properties'] as Record<string, Node>;
    expect(trafficProps['commit']?.['pattern']).toBe(SCHEMA_PATTERNS.commit);
    const topProps = schema['properties'] as Record<string, Node>;
    expect(topProps['traffic']?.['maxItems']).toBe(MAX_PAYLOAD_COMMITS);
    expect(schema['required']).not.toContain('traffic');
  });

  it('is closed at every level and keeps the environment out of the body', () => {
    const objects: Node[] = [];
    const walk = (node: unknown): void => {
      if (typeof node !== 'object' || node === null) return;
      if ((node as Node)['type'] === 'object') objects.push(node as Node);
      for (const value of Object.values(node)) walk(value);
    };
    walk(schema);
    expect(objects.length).toBeGreaterThanOrEqual(4);
    for (const node of objects) expect(node['additionalProperties']).toBe(false);
    expect(JSON.stringify(schema)).not.toMatch(/"environment"/);
  });

  it('refuses a path with .., an absolute path, an unknown field, an e-mail address and a URL', () => {
    const valid = buildPharnPayload([group(EVERY_FIELD as unknown as ErrorRecord)]);
    const withFrame = (frame: unknown) => ({
      ...valid,
      groups: [{ ...valid?.groups[0], frames: [frame] }],
    });
    const frame = { inApp: true, path: 'src/a.ts', line: 1, column: 1 };
    expect(schemaErrors(withFrame(frame))).toEqual([]);
    for (const path of ['../a.ts', 'src/../a.ts', '/src/a.ts', 'a\\b.ts', 'x/alice@example.com']) {
      expect(schemaErrors(withFrame({ ...frame, path })), path).not.toEqual([]);
    }
    expect(schemaErrors(withFrame({ ...frame, file: '/srv/a.ts' }))).not.toEqual([]);
    expect(schemaErrors(withFrame({ inApp: false, path: 'src/a.ts' }))).not.toEqual([]);
    expect(schemaErrors(withFrame({ ...frame, function: 'https://x.example' }))).not.toEqual([]);
    expect(schemaErrors({ ...valid, environment: 'production' })).not.toEqual([]);
    expect(
      schemaErrors({ ...valid, groups: [{ ...valid?.groups[0], message: 'boom' }] }),
    ).not.toEqual([]);
    expect(
      schemaErrors({ ...valid, groups: [{ ...valid?.groups[0], class: 'alice@example.com' }] }),
    ).not.toEqual([]);
  });
});
