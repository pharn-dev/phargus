const LONG_RUN = /[A-Za-z0-9]{20,}/g;
const SCATTERED_DIGITS = /[0-9][A-Za-z]+[0-9]/;

/**
 * Whether a run is words in camel case with numbers (`Base64ToUtf8ConversionError`): it has a word of
 * four lowercase letters, a capital starts each word after a number, and at most a quarter of it is
 * capitals. In lowercase base36 or hex a digit comes before a lowercase letter, and uppercase base32
 * or hex has no word, so neither ever passes; of random base62 runs of 20 characters 1 in 400 does,
 * of 32 characters 1 in 6000 (`looks-like-secret.test.ts`).
 */
function isWords(run: string): boolean {
  const capitals = run.match(/[A-Z]/g)?.length ?? 0;
  return /[a-z]{4}/.test(run) && !/[0-9][a-z]/.test(run) && capitals * 4 <= run.length;
}

/**
 * Whether `text` holds a run shaped like a random token: 20 or more letters and digits with digits in
 * at least two places (`ghp_…`, a hex digest), unless the run is words with numbers. A heuristic: a
 * short or word-like secret passes, and so does a token with digits in one place or none. No pattern
 * backtracks: the time is linear in the text.
 */
export function looksLikeSecret(text: string): boolean {
  return (text.match(LONG_RUN) ?? []).some((run) => SCATTERED_DIGITS.test(run) && !isWords(run));
}
