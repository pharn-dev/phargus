import { describe, expect, it } from 'vitest';
import { looksLikeSecret } from './looks-like-secret.js';

// CORE-1130: what the pharn.dev link and the OTLP metadata profile treat as a random token. The
// tokens are built here, so no secret scanner reads them as credentials.

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = LOWER.toUpperCase();
const DIGITS = '0123456789';

/** mulberry32: a seeded generator, so every run draws the same tokens. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 20,000 random tokens; those with digits in at least two places, and how many are not caught. */
function draw(alphabet: string, length: number): { drawn: number; missed: number } {
  const random = seeded(length);
  let drawn = 0;
  let missed = 0;
  for (let i = 0; i < 20_000; i += 1) {
    let token = '';
    while (token.length < length) token += alphabet[Math.floor(random() * alphabet.length)];
    if (!/[0-9][A-Za-z]+[0-9]/.test(token)) continue;
    drawn += 1;
    if (!looksLikeSecret(token)) missed += 1;
  }
  return { drawn, missed };
}

describe('looksLikeSecret', () => {
  it.each([
    'Base64ToUtf8ConversionError',
    'Http2ToHttp1DowngradeError',
    'S3MultipartUploadV2Error',
    'X509CertificateV3ParserError',
    'EC2MetadataV1FallbackError',
    'CipherChaCha20Poly1305',
    'OAuth2AuthenticationError',
    'PrismaClientKnownRequestError',
    'convertUtf8ToUtf16String',
    'convertIPv4ToIPv6Address',
    'Object.uint8ArrayToBase64String',
    'ERR_HTTP2_STREAM_ERROR',
    '',
  ])('takes %s for words', (text) => {
    expect(looksLikeSecret(text)).toBe(false);
  });

  it.each([
    ['a prefixed token', ['ghp', 'aB3d'.repeat(9)].join('_')],
    ['a hex digest', '9f86d081'.repeat(4)],
    ['uppercase base32', 'GEZDGNBVGY3TQOJQ'.repeat(2)],
    ['a token after a word', `loadUser.${'Zk4T'.repeat(6)}`],
  ])('takes %s for a token', (_, text) => {
    expect(looksLikeSecret(text)).toBe(true);
  });

  it.each([
    ['base36', LOWER + DIGITS],
    ['uppercase base36', UPPER + DIGITS],
    ['hex', `abcdef${DIGITS}`],
    ['uppercase hex', `ABCDEF${DIGITS}`],
    ['base32', `${UPPER}234567`],
  ])('catches every random %s token with digits in two places', (_, alphabet) => {
    for (const length of [20, 32, 40]) {
      const { drawn, missed } = draw(alphabet, length);
      expect(drawn).toBeGreaterThan(10_000);
      expect(missed, `length ${String(length)}`).toBe(0);
    }
  });

  it('catches all but a few random base62 tokens with digits in two places', () => {
    // Measured over 1,000,000 draws: 0.24 % missed at 20 characters, 0.017 % at 32, 0.0035 % at 40.
    for (const [length, most] of [
      [20, 0.005],
      [32, 0.001],
      [40, 0.0005],
    ] as const) {
      const { drawn, missed } = draw(UPPER + LOWER + DIGITS, length);
      expect(missed / drawn, `length ${String(length)}`).toBeLessThan(most);
    }
  });

  it('cannot tell a short secret, or one with digits in one place, from a name', () => {
    expect(looksLikeSecret('hunter2')).toBe(false);
    expect(looksLikeSecret(`${'qWxZ'.repeat(6)}7`)).toBe(false);
  });

  it('is linear in the text: a pattern that backtracks would time this out', () => {
    for (const part of ['a', 'A', '1', 'a1', 'aA', 'Aa1', `${'a'.repeat(19)}-`]) {
      expect(typeof looksLikeSecret(`${part.repeat(100_000)}!`)).toBe('boolean');
    }
  });
});
