import { describe, expect, it } from 'vitest';
import { MESSAGE_MARKERS } from './fixtures/message-markers.js';
import { redactMessage } from './redact-message.js';

// CORE-1136: what an error message holds once it is redacted. The corpus is in
// fixtures/message-markers.ts; the exporter's test sends the same corpus.

/** Test values, not credentials: built so no secret scanner reads them as one. */
const KEY = ['test', 'key', 'redact'].join('-');
const OTHER_KEY = ['test', 'key', 'other'].join('-');
const ID = /^\[id:[0-9a-f]{12}\]$/;

describe('redactMessage', () => {
  it.each(MESSAGE_MARKERS)('leaves nothing planted: $kind', ({ message, planted }) => {
    const redacted = redactMessage(message, KEY);
    for (const marker of planted) {
      // Else the check below could not fail.
      expect(message).toContain(marker);
      expect(redacted).not.toContain(marker);
    }
    expect(redacted).toMatch(/\[(?:secret|number|id:[0-9a-f]{12})\]/);
  });

  it.each([
    "Cannot read properties of undefined (reading 'name')",
    'timeout of 5000ms exceeded',
    'x is not a function',
    'Unexpected token < in JSON at position 0',
    'Maximum call stack size exceeded',
    'heap used 512MB of 1.5GiB (34%), offset -12 after 3 retries!',
    'getaddrinfo ENOTFOUND',
    'Invalid value for user.address.street: expected string, received undefined',
    'Nie można odczytać właściwości',
    '',
    '... -- ???',
  ])('keeps an ordinary message as it is: %s', (message) => {
    expect(redactMessage(message, KEY)).toBe(message);
  });

  it('replaces only the value', () => {
    const values: [string, RegExp][] = [
      ['connect ECONNREFUSED 10.0.0.5:5432', /^connect ECONNREFUSED \[id:[0-9a-f]{12}\]$/],
      ['no user alice@example.com.', /^no user \[id:[0-9a-f]{12}\]\.$/],
      ['card 4111111111111111 declined', /^card \[number\] declined$/],
      ['password: hunter failed', /^password: \[secret\] failed$/],
      ['Cookie: a=b; c=d\nstatus 401', /^Cookie: \[secret\]\nstatus 401$/],
      ['sent Bearer abc to it', /^sent Bearer \[secret\] to it$/],
      ['took [secret] and [number]', /^took \[secret\] and \[number\]$/],
    ];
    for (const [message, expected] of values) expect(redactMessage(message, KEY)).toMatch(expected);
  });

  it('gives a value the same id with the same key and another one with another key', () => {
    const id = redactMessage('alice@example.com', KEY);
    expect(id).toMatch(ID);
    expect(redactMessage('no user alice@example.com!', KEY)).toBe(`no user ${id}!`);
    expect(redactMessage('bob@example.com', KEY)).not.toBe(id);
    const other = redactMessage('alice@example.com', OTHER_KEY);
    expect(other).toMatch(ID);
    expect(other).not.toBe(id);
  });

  it('does not take an id written in the message for its own', () => {
    expect(redactMessage('[id:0123456789ab]', KEY)).not.toContain('0123456789ab');
  });

  it.each([
    ['an email', 'marker.person@example.com', 8],
    ['a card', '4111 1111 1111 1111', 11],
    ['a card in dashes', '4111-1111-1111-1111', 9],
    ['a JWT', ['ey', 'JhbGciOiJIUzI1NiJ9.markerbody'].join(''), 22],
    ['a key', ['gh', 'p_markermarker'].join(''), 3],
  ])('drops the half of %s that the cut at 512 characters left', (_kind, value, before) => {
    const start = 'word '.repeat(200).slice(0, 511 - before);
    // The collector cuts first; an error handed straight to the exporter is cut here.
    for (const message of [`${start} ${value} tail`, `${start} ${value}`.slice(0, 512)]) {
      const redacted = redactMessage(message, KEY);
      expect(redacted).toMatch(/^word(?: \w+)*$/);
      expect(redacted.replace(/\bw(?:o(?:rd?)?)?\b/g, '').trim()).toBe('');
      expect(redacted.length).toBeGreaterThan(400);
    }
  });

  it('is at most 1024 characters long', () => {
    expect(redactMessage('a1 '.repeat(400), KEY)).toHaveLength(1024);
  });

  it('is fast on hostile input', () => {
    const hostile = [
      '-----BEGIN PRIVATE KEY-----',
      '-----BEGIN ',
      'password:"',
      'password',
      'a://',
      'a-',
      '1 ',
      '1(',
      '.',
      '=',
      ' ',
      'cookie:',
      'bearer ',
      '\\"',
    ].map((piece) => piece.repeat(100_000));
    const started = performance.now();
    for (const message of hostile) redactMessage(message, KEY);
    // Each is cut to 512 characters first; the limit leaves room for a loaded machine.
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it.each([
    ['a name', 'no account for Alice Marker'],
    ['a user name of letters only', 'unknown user alice.marker'],
    ['a host name of letters only', 'getaddrinfo ENOTFOUND db.internal.example.com'],
    ['a secret of letters only, with no label', 'cannot decode opensesame'],
    ['a number of up to 5 digits', 'wrong code 4321 for postcode 90210'],
  ])('known gap (docs/LIMITS.md §6): keeps %s', (_kind, message) => {
    expect(redactMessage(message, KEY)).toBe(message);
  });

  it('masks harmless words that are not plain letters too', () => {
    for (const word of ['utf8', 'P2002', 'application/json', 'v1.2.3', '1.2.3', '2026-01-02']) {
      expect(redactMessage(word, KEY)).toMatch(ID);
    }
    // A long hex id is masked whole, so two of them cannot be told apart.
    expect(redactMessage('9f86d081'.repeat(4), KEY)).toBe('[secret]');
  });
});
