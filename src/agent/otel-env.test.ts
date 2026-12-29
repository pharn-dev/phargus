import { describe, expect, it } from 'vitest';
import { COMMIT_VARIABLES, readCommit, type CommitReading } from './commit.js';
import { readOtelEnv } from './otel-env.js';

// CORE-1132: the service name, version and commit from OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES.

const SHA = 'fa1eade47b73733d6312d5abfad33ce9e4068081';
const REVISION = `vcs.ref.head.revision=${SHA}`;
const OTEL_REVISION = 'the revision in OTEL_RESOURCE_ATTRIBUTES';
const NOTHING = {
  serviceName: undefined,
  serviceVersion: undefined,
  revision: undefined,
  problem: undefined,
};

function readList(list: string) {
  return readOtelEnv({ OTEL_RESOURCE_ATTRIBUTES: list });
}

describe('readOtelEnv', () => {
  it('reads OTEL_SERVICE_NAME ahead of service.name', () => {
    const env = { OTEL_SERVICE_NAME: 'orders', OTEL_RESOURCE_ATTRIBUTES: 'service.name=other' };
    expect(readOtelEnv(env).serviceName).toBe('orders');
  });

  it('reads service.name, service.version and vcs.ref.head.revision', () => {
    expect(readList(`service.name=orders,service.version=1.4.2,${REVISION}`)).toEqual({
      serviceName: 'orders',
      serviceVersion: '1.4.2',
      revision: SHA,
      problem: undefined,
    });
  });

  it('reads vcs.repository.ref.revision, and the current name ahead of it in either order', () => {
    const deprecated = 'vcs.repository.ref.revision=abcdef1';
    expect(readList(deprecated).revision).toBe('abcdef1');
    expect(readList(`${deprecated},${REVISION}`).revision).toBe(SHA);
    expect(readList(`${REVISION},${deprecated}`).revision).toBe(SHA);
  });

  it.each([
    ['an encoded comma and equals sign', 'service.name=a%2Cb%3Dc', 'a,b=c'],
    ['spaces around keys and values', ' service.name = orders api , k = v ', 'orders api'],
    ['a trailing comma', 'service.name=orders,', 'orders'],
    ['a repeated key: the last one', 'service.name=first,service.name=last', 'last'],
    ['a value of 255 characters', `service.name=${'a'.repeat(255)}`, 'a'.repeat(255)],
    [
      'a value of 255 characters once decoded',
      `service.name=${'%41'.repeat(255)}`,
      'A'.repeat(255),
    ],
  ])('parses %s', (_label, list, serviceName) => {
    expect(readList(list)).toEqual({ ...NOTHING, serviceName });
  });

  it.each([
    ['a pair without =', 'marker'],
    ['a pair with two =', 'k=marker=v'],
    ['an empty key', '=marker'],
    ['a bad percent escape', 'k=marker%zz'],
    ['a key of 256 characters', `${'marker'.padEnd(256, 'a')}=v`],
    ['a value of 256 characters', `k=${'marker'.padEnd(256, 'a')}`],
  ])(
    'discards the whole list for %s, keeps OTEL_SERVICE_NAME, never quotes the list',
    (_label, bad) => {
      const { problem, ...read } = readOtelEnv({
        OTEL_SERVICE_NAME: 'orders',
        OTEL_RESOURCE_ATTRIBUTES: `service.name=other,service.version=1,${REVISION},${bad}`,
      });
      expect(read).toEqual({
        serviceName: 'orders',
        serviceVersion: undefined,
        revision: undefined,
      });
      expect(problem).toContain('ignoring OTEL_RESOURCE_ATTRIBUTES');
      expect(problem).not.toContain('marker');
    },
  );

  it('treats empty and blank variables and values as unset', () => {
    expect(readOtelEnv({})).toEqual(NOTHING);
    expect(readOtelEnv({ OTEL_SERVICE_NAME: '', OTEL_RESOURCE_ATTRIBUTES: '' })).toEqual(NOTHING);
    expect(readOtelEnv({ OTEL_SERVICE_NAME: ' ', OTEL_RESOURCE_ATTRIBUTES: ' ' })).toEqual(NOTHING);
    expect(readList('service.name=,service.version=,vcs.ref.head.revision=')).toEqual(NOTHING);
  });

  it('returns nothing for deployment.environment.name and deployment.environment', () => {
    expect(
      readList('deployment.environment.name=production,deployment.environment=production'),
    ).toEqual(NOTHING);
  });
});

describe('readCommit with the OpenTelemetry variables', () => {
  const env = { OTEL_RESOURCE_ATTRIBUTES: REVISION };

  it('PHARN_NODE_DIAGNOSTICS_COMMIT wins over it', () => {
    expect(readCommit({ ...env, PHARN_NODE_DIAGNOSTICS_COMMIT: 'abcdef1' })).toEqual({
      commit: 'abcdef1',
      ignored: 0,
      variable: 'PHARN_NODE_DIAGNOSTICS_COMMIT',
    });
  });

  it.each(COMMIT_VARIABLES.slice(1))('it wins over %s', (name) => {
    expect(readCommit({ ...env, [name]: 'abcdef1' })).toEqual({
      commit: SHA,
      ignored: 0,
      variable: OTEL_REVISION,
    });
  });

  it('a PHARN_NODE_DIAGNOSTICS_COMMIT that is not a commit does not fall through to it', () => {
    expect(readCommit({ ...env, PHARN_NODE_DIAGNOSTICS_COMMIT: 'main' })).toEqual({
      ignored: 1,
      variable: 'PHARN_NODE_DIAGNOSTICS_COMMIT',
    });
  });

  it.each<[string, string, CommitReading]>([
    [
      'gives way to a platform commit and is not counted',
      SHA,
      { commit: SHA, ignored: 0, variable: 'VERCEL_GIT_COMMIT_SHA' },
    ],
    [
      'gives way to a platform value that is not a commit either, which is counted',
      'main',
      { ignored: 1, variable: 'VERCEL_GIT_COMMIT_SHA' },
    ],
    ['is counted when no platform variable is set', '', { ignored: 1, variable: OTEL_REVISION }],
  ])('a revision that is not a commit %s', (_label, platform, expected) => {
    expect(
      readCommit({
        OTEL_RESOURCE_ATTRIBUTES: 'vcs.ref.head.revision=123',
        VERCEL_GIT_COMMIT_SHA: platform,
      }),
    ).toEqual(expected);
  });

  it('a malformed list counts nothing, is reported, and leaves the platform commit', () => {
    const malformed = { OTEL_RESOURCE_ATTRIBUTES: `${REVISION},bad` };
    const problem = expect.stringContaining('ignoring OTEL_RESOURCE_ATTRIBUTES') as string;
    expect(readCommit(malformed)).toEqual({ ignored: 0, problem });
    expect(readCommit({ ...malformed, VERCEL_GIT_COMMIT_SHA: 'abcdef1' })).toEqual({
      commit: 'abcdef1',
      ignored: 0,
      variable: 'VERCEL_GIT_COMMIT_SHA',
      problem,
    });
  });

  it('with PHARN_NODE_DIAGNOSTICS_COMMIT set, a malformed list is not reported', () => {
    expect(
      readCommit({ OTEL_RESOURCE_ATTRIBUTES: 'bad', PHARN_NODE_DIAGNOSTICS_COMMIT: SHA }),
    ).toEqual({
      commit: SHA,
      ignored: 0,
      variable: 'PHARN_NODE_DIAGNOSTICS_COMMIT',
    });
  });
});
