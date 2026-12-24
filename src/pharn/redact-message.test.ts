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
    'Invalid value for address: expected string, received undefined',
    'status 404, 500, 503',
    'Unauthorized: the login page did not answer',
    'EPROTONOSUPPORT ERR_HTTP_HEADERS_SENT UnhandledPromiseRejectionWarning getOwnPropertyDescriptor',
    "Duplicate entry 'x' for key 'id'",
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
      ['card 4111    1111    1111    1111 declined', /^card \[number\] declined$/],
      ['pw: hunter', /^pw: \[secret\]$/],
      ['got Bearer: opensesame here', /^got Bearer \[secret\] here$/],
      [
        'Invalid value for user.address.street: expected string, received undefined',
        /^Invalid value for \[id:[0-9a-f]{12}\]: expected string, received undefined$/,
      ],
      ['password: hunter failed', /^password: \[secret\]$/],
      ['password: hunter failed\nstatus 401', /^password: \[secret\]\nstatus 401$/],
      ['"password": "hunter two", status 401', /^"password": \[secret\], status 401$/],
      ['sent Bearer "abc" to it', /^sent Bearer \[secret\]" to it$/],
      ['ｐａｓｓｗｏｒｄ： ｈｕｎｔｅｒ', /^password: \[secret\]$/],
      ['pass\u200Bword: hunter', /^password: \[secret\]$/],
      ['ids 1,234,567,890', /^ids \[number\]$/],
      ['took 5\u00B5s', /^took 5\u03BCs$/],
      [
        'GET (https://api.example.com/a?names=alice,bob), then 500',
        /^GET \(\[id:[0-9a-f]{12}\]\), then 500$/,
      ],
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
    const url = redactMessage('https://x.example.com/a', KEY);
    expect(url).toMatch(ID);
    expect(redactMessage('(https://x.example.com/a), z', KEY)).toBe(`(${url}), z`);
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
    ['a phone number', '+1 (212) 555-1234', 11],
    ['a number with commas and spaces', '1,234, 567, 890', 11],
    ['a card in spaced dashes', '4111 - 1111 - 1111 - 1111', 15],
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

  it('drops whole words and groups at the cut, never a part of one', () => {
    const words = 'word '.repeat(100).trimEnd();
    expect(redactMessage(`${words} +1 (212) 555-1234`, KEY)).toBe(words);
    // The cut falls after "56": the number goes, and `hunter2` is still one word.
    const start = ' word'.repeat(99) + ' ';
    expect(redactMessage(`${start}hunter2 1234 56 789`, KEY)).toBe(
      start + redactMessage('hunter2', KEY),
    );
    expect(redactMessage('a'.repeat(600), KEY)).toBe('');
  });

  it('is at most 1024 characters long', () => {
    expect(redactMessage('a1 '.repeat(400), KEY)).toHaveLength(1024);
  });

  it('is fast on hostile input', () => {
    const fill = (piece: string): string => piece.repeat(512).slice(0, 511);
    const pieces = [
      '-----BEGIN PRIVATE KEY-----',
      '-----BEGIN ',
      'password:"',
      'pass',
      'key',
      'key ',
      'pin-',
      'e-mail',
      'user id',
      'key:\n ',
      'key: a\n ',
      '\\"key\\":\\"',
      'cookie: a\n ',
      'cookie:',
      'bearer ',
      'bearer "',
      'a://',
      'a:/',
      'a.',
      'a-',
      '1 ',
      '1(',
      '1,',
      '1 - ',
      '1 1 1 1 1 1 1 1 a ',
      '.',
      '=',
      ' ',
      '\\"',
      'aB',
      "a'",
      '\u200Bp',
      '\uFDFA',
    ];
    const hostile = [
      ...pieces.map(fill),
      '1'.repeat(511) + '"x',
      '-1'.repeat(255) + '"x',
      'key' + ' '.repeat(508),
      '.'.repeat(510) + 'a',
      '1'.repeat(510) + 'a',
    ];
    for (const message of hostile) {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 5; run += 1) {
        const started = performance.now();
        redactMessage(message, KEY);
        best = Math.min(best, performance.now() - started);
      }
      expect(best, JSON.stringify(message.slice(0, 20))).toBeLessThan(25);
    }
  });

  it.each([
    ['a name', 'no account for Alice Marker'],
    ['a user name of letters only', 'unknown user alice_marker'],
    ['a host name of letters only', 'getaddrinfo ENOTFOUND db-internal'],
    ['a secret of letters only, with no label', 'cannot decode opensesame'],
    ['a secret of letters in groups', 'cannot decode abcd-efgh-ijkl-mnop'],
    ['up to 11 random letters', 'cannot decode kJhGfDsAqWe'],
    ['a secret after a label with no sign', 'the password is hunter'],
    ['a quoted secret after a label with no sign', "wrong password 'hunter'"],
    ['a secret after a label and other words', 'password for alice: hunter'],
    ['a label with a look-alike letter', 'p\u0430ssword: hunter'],
    ['a number of up to 5 digits', 'wrong code 4321 for postcode 90210'],
    ['a phone number of fewer than nine digits', 'call 555 0104'],
    ['coordinates', 'near 52.22977 21.01178'],
  ])('known gap (docs/LIMITS.md §6): keeps %s', (_kind, message) => {
    expect(redactMessage(message, KEY)).toBe(message);
  });

  it('known gap (docs/LIMITS.md §6): keeps words after a labelled value', () => {
    expect(redactMessage("password: 'open' sesame", KEY)).toBe('password: [secret] sesame');
    expect(redactMessage('password: hunter\nsesame', KEY)).toBe('password: [secret]\nsesame');
  });

  it('masks harmless words that are not plain letters too', () => {
    for (const word of [
      'utf8',
      'P2002',
      'application/json',
      'v1.2.3',
      '1.2.3',
      '2026-01-02',
      'this.foo.bar',
      'JSON.parse',
      'Node.js',
      'DOMException',
      'XMLHttpRequest',
      'internationalization',
    ]) {
      expect(redactMessage(word, KEY)).toMatch(ID);
    }
    expect(redactMessage('TokenExpiredError: jwt expired', KEY)).toBe(
      'TokenExpiredError: [secret]',
    );
    expect(redactMessage('side: left', KEY)).toBe('side: [secret]');
    // A long hex id is masked whole, so two of them cannot be told apart.
    expect(redactMessage('9f86d081'.repeat(4), KEY)).toBe('[secret]');
  });
});
