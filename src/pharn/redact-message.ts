import { createHmac } from 'node:crypto';
import { MAX_ERROR_STRING_LENGTH } from '../collector/error-record.js';
import { looksLikeSecret } from '../shared/looks-like-secret.js';

// The redaction of an error message before it leaves the process (CORE-1136). It keeps what it knows
// to be harmless (words, short numbers) and replaces the rest. What it lets through is in
// docs/LIMITS.md §6; the order of the steps matters.

/** Longest redacted message: an id can be longer than the word it replaces. */
const MAX_REDACTED_LENGTH = 1024;
/** Hex characters of the HMAC an id shows. */
const ID_LENGTH = 12;

/** The last word of a cut message, with the digit groups before it: half a value cannot be judged. */
const CUT_TAIL = /[\d\s-]*[^\s"'`<>()[\]{},;|]*$/;

/** What stands between a label and its value: `:`, `=` or `=>`, after a quote, also an escaped one. */
const ASSIGN = String.raw`["'\x60\\]{0,4}\s*[:=]>?\s*`;
const PRIVATE_KEY = String.raw`PRIVATE KEY(?: BLOCK)?-----`;

const PEM = new RegExp(
  String.raw`-----BEGIN [A-Z ]{0,40}${PRIVATE_KEY}[\s\S]*?(?:-----END [A-Z ]{0,40}${PRIVATE_KEY}|$)`,
  'g',
);
const HEADER = new RegExp(String.raw`((?:authorization|cookies?)${ASSIGN}).+`, 'gi');
const SCHEME = /\b(bearer|basic)\s+[^\s"',;]+/gi;
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*@[^\s"'<>]*/gi;
/** The value is a quoted text up to the same quote, or everything up to a space. */
const LABELLED = new RegExp(
  String.raw`((?:passw(?:or)?d|passphrase|pwd|secret|token|(?:api|access|private|secret)[ _-]?key|credentials?|session(?:[ _-]?id)?|signature|(?<![a-z0-9])(?:pin|otp|cvv|cvc))[\w-]{0,20}${ASSIGN})` +
    String.raw`(?:(\\*["'\x60])[\s\S]*?(?:(?<!\\)\2|$)|\S+)`,
  'gi',
);
/** Nine digits or more, in a row or in groups: a card, phone, account or social security number. */
const LONG_NUMBER = /(?<![\p{L}\p{N}_-])\d(?:[\s()-]{0,3}\d){8,}(?![\p{L}\p{N}_])/gu;

const TOKEN = /[^\s"'`<>()[\]{},;|]+/gu;
const TRAILING_PUNCTUATION = /[:=!?.]+$/;
const SECRET_PREFIX =
  /^(?:eyJ|[sprw]k[-_]|whsec_|gh[opsur]_|github_pat_|glpat-|xox[a-z]-|npm_|pypi-|AKIA|ASIA|AIza|ya29\.|SG\.)/;
const WORD = /^[\p{L}\p{M}_$#.-]{1,40}$/u;
const SHORT_NUMBER = /^[+-]?\d{1,5}(?:\.\d{1,5})?(?:%|[mnuµ]?s|[kKMG]?i?B)?$/;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function redactToken(token: string, key: string): string {
  const text = token.replace(TRAILING_PUNCTUATION, '');
  const rest = token.slice(text.length);
  if (SECRET_PREFIX.test(text) || looksLikeSecret(text)) return `[secret]${rest}`;
  if (WORD.test(text) || SHORT_NUMBER.test(text) || !LETTER_OR_DIGIT.test(text)) return token;
  const id = createHmac('sha256', key).update(text).digest('hex').slice(0, ID_LENGTH);
  return `[id:${id}]${rest}`;
}

/**
 * `text` with its secrets as `[secret]`, its long numbers as `[number]` and every word that is not
 * plain letters or a short number as `[id:…]`, an HMAC-SHA256 with `key`: the same value has the
 * same id, and only a holder of the key can check a guess. Reads the first MAX_ERROR_STRING_LENGTH
 * characters, what the collector keeps. The brackets and what is in them (`secret`, `number`) pass
 * the last step as they are; an id is never read again.
 */
export function redactMessage(text: string, key: string): string {
  const kept =
    text.length < MAX_ERROR_STRING_LENGTH
      ? text
      : text.slice(0, MAX_ERROR_STRING_LENGTH).replace(CUT_TAIL, '');
  return kept
    .replace(PEM, '[secret]')
    .replace(HEADER, '$1[secret]')
    .replace(SCHEME, '$1 [secret]')
    .replace(URL_CREDENTIALS, '[secret]')
    .replace(LABELLED, '$1[secret]')
    .replace(LONG_NUMBER, '[number]')
    .replace(TOKEN, (token) => redactToken(token, key))
    .slice(0, MAX_REDACTED_LENGTH);
}
