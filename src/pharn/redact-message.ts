import { createHmac } from 'node:crypto';
import { MAX_ERROR_STRING_LENGTH } from '../collector/error-record.js';
import { looksLikeSecret } from '../shared/looks-like-secret.js';

// The redaction of an error message before it leaves the process (CORE-1136). It keeps what it knows
// to be harmless (words, short numbers) and replaces the rest. What it lets through is in
// docs/LIMITS.md §6; the order of the steps matters. Every pattern is at worst quadratic, on at most
// MAX_ERROR_STRING_LENGTH characters.

/** Longest redacted message: an id can be longer than the word it replaces. */
const MAX_REDACTED_LENGTH = 1024;
/** Hex characters of the HMAC an id shows. */
const ID_LENGTH = 12;

/** Characters that do not show (zero-width, soft hyphen, variation selector): one can split a label. */
const INVISIBLE = /[\p{Cf}\p{DI}]/gu;

/** The characters that end a word, for a character class. */
const BREAK = String.raw`\s"'\x60<>()[\]{},;|`;
const BREAKS = new RegExp(`([${BREAK}]+)`);
/** What can stand between the groups of a long number, and such a group. */
const GROUP_GAP = /^[\s(),]+$/;
const DIGIT_GROUP = /^[\d+-]+$/;

/** What stands between a label and its value: `:`, `=`, `=>` or `->`, after a quote or a bracket. */
const ASSIGN = String.raw`["'\x60\\)\]]{0,4}\s*(?:[:=]>?|->)\s*`;
/** The rest of the line, and the indented lines after it: a list or an object printed in lines. */
const REST = String.raw`.+(?:\r?\n[ \t].*)*`;
const PRIVATE_KEY = String.raw`PRIVATE KEY(?: BLOCK)?-----`;

const PEM = new RegExp(
  String.raw`-----BEGIN [A-Z ]{0,40}${PRIVATE_KEY}[\s\S]*?(?:-----END [A-Z ]{0,40}${PRIVATE_KEY}|$)`,
  'g',
);
const HEADER = new RegExp(String.raw`((?:authorization|cookies?)${ASSIGN})${REST}`, 'gi');
const SCHEME = /\b(bearer|basic)[\s:=]+["'`\\]{0,4}[^\s"'`,;]+/gi;
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*@[^\s"'<>]*/gi;
/** The value is a quoted text up to the same quote, else REST. `pass` also finds `dbPassword`. */
const LABELLED = new RegExp(
  String.raw`((?:pass|pwd|secret|token|key|user|login|e-?mail|credential|session|signature|(?<![a-z0-9])(?:auth|sid|pin|otp|cvv|cvc|pw))[\w-]*(?: id| name)?${ASSIGN})` +
    String.raw`(?:(\\*["'\x60])[\s\S]*?(?:(?<!\\)\2|$)|${REST})`,
  'gi',
);
/** Nine digits or more, in a row or in groups: a card, phone, account or social security number. */
const LONG_NUMBER = /(?<![\p{L}\p{N}_-])\d(?:(?:[\s()-]{0,6}|,)\d){8,}(?![\p{L}\p{N}_])/gu;

/** A URL up to a space, quote or angle bracket, else a word. */
const TOKEN = new RegExp(String.raw`[^${BREAK}]*://[^\s"'\x60<>]+|[^${BREAK}]+`, 'gu');
const TRAILING_PUNCTUATION = /[:=!?.,;)\]}|]+$/;
const SECRET_PREFIX =
  /^(?:eyJ|[sprw]k[-_]|whsec_|gh[opsur]_|github_pat_|glpat-|xox[a-z]-|npm_|pypi-|AKIA|ASIA|AIza|ya29\.|SG\.)/;
const WORD = /^[\p{L}\p{M}_$#-]{1,40}$/u;
/** `µs` is written with U+03BC here: NFKC turns the micro sign into that Greek letter. */
const SHORT_NUMBER = /^[+-]?\d{1,5}(?:\.\d{1,5})?(?:%|[mnu\u03BC]?s|[kKMG]?i?B)?$/;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Whether a run of ASCII letters is too long, or has too many capitals, for a word or a name. */
function looksRandom(letters: string): boolean {
  const capitals = letters.match(/[A-Z]/g)?.length ?? 0;
  if (capitals === letters.length) return capitals >= 16;
  if (/^[A-Z]?[a-z]+$/.test(letters)) return letters.length >= 20;
  return letters.length >= 12 && capitals * 4 > letters.length;
}

function isWord(text: string): boolean {
  return WORD.test(text) && !(text.match(/[A-Za-z]+/g) ?? []).some(looksRandom);
}

function redactToken(token: string, key: string): string {
  const text = token.replace(TRAILING_PUNCTUATION, '');
  const rest = token.slice(text.length);
  if (SECRET_PREFIX.test(text) || looksLikeSecret(text)) return `[secret]${rest}`;
  if (isWord(text) || SHORT_NUMBER.test(text) || !LETTER_OR_DIGIT.test(text)) return token;
  const id = createHmac('sha256', key).update(text).digest('hex').slice(0, ID_LENGTH);
  return `[id:${id}]${rest}`;
}

/**
 * `text`, which was cut, without its last word and the groups of digits before it: half a value
 * cannot be judged, and the groups can be the start of a long number.
 */
function dropCutTail(text: string): string {
  // Words at the even places, what separates them at the odd ones.
  const parts = text.split(BREAKS);
  parts.pop();
  while (GROUP_GAP.test(parts.at(-1) ?? '') && DIGIT_GROUP.test(parts.at(-2) ?? '')) {
    parts.splice(-2);
  }
  return parts.join('').trimEnd();
}

/** The first MAX_ERROR_STRING_LENGTH characters, as they read: no invisible ones, plain forms (NFKC). */
function readable(text: string): string {
  const plain = text.slice(0, MAX_ERROR_STRING_LENGTH).replace(INVISIBLE, '').normalize('NFKC');
  if (text.length < MAX_ERROR_STRING_LENGTH && plain.length < MAX_ERROR_STRING_LENGTH) return plain;
  return dropCutTail(plain.slice(0, MAX_ERROR_STRING_LENGTH));
}

/**
 * `text` with its secrets as `[secret]`, its long numbers as `[number]` and every word that is not
 * plain letters or a short number as `[id:…]`, an HMAC-SHA256 with `key`: the same value has the
 * same id, and whoever holds the key, the endpoint too, can check a guess. Reads the first
 * MAX_ERROR_STRING_LENGTH characters, what the collector keeps. The brackets and what is in them
 * (`secret`, `number`) pass the last step as they are; an id is never read again.
 */
export function redactMessage(text: string, key: string): string {
  return readable(text)
    .replace(PEM, '[secret]')
    .replace(HEADER, '$1[secret]')
    .replace(SCHEME, '$1 [secret]')
    .replace(URL_CREDENTIALS, '[secret]')
    .replace(LABELLED, '$1[secret]')
    .replace(LONG_NUMBER, '[number]')
    .replace(TOKEN, (token) => redactToken(token, key))
    .slice(0, MAX_REDACTED_LENGTH);
}
