/** The variable that names the commit the process runs. It wins over every platform variable. */
export const COMMIT_VARIABLE = 'PHARGUS_COMMIT';

/**
 * The variables read for the commit, in order: `PHARGUS_COMMIT`, then those that hosting
 * platforms set in the running process to the full sha of the deployed commit. Each one is listed
 * in that platform's documentation as available at runtime:
 *
 * - `VERCEL_GIT_COMMIT_SHA` (Vercel, "Both build and runtime"):
 *   https://vercel.com/docs/environment-variables/system-environment-variables
 * - `RENDER_GIT_COMMIT` (Render): https://render.com/docs/environment-variables
 * - `RAILWAY_GIT_COMMIT_SHA` (Railway, deploys from a GitHub trigger):
 *   https://docs.railway.com/reference/variables
 * - `HEROKU_BUILD_COMMIT` (Heroku, `runtime-dyno-build-metadata` lab) and the deprecated
 *   `HEROKU_SLUG_COMMIT` (`runtime-dyno-metadata` lab):
 *   https://devcenter.heroku.com/articles/dyno-metadata
 *
 * Left out: `SOURCE_VERSION` (Heroku) and `CF_PAGES_COMMIT_SHA` (Cloudflare Pages) are documented
 * for builds, not running processes; `GITHUB_SHA` belongs to a CI job, where on a pull request it
 * is a merge commit; `K_REVISION` (Cloud Run) is a revision name, not a sha.
 */
export const COMMIT_VARIABLES: readonly string[] = Object.freeze([
  COMMIT_VARIABLE,
  'VERCEL_GIT_COMMIT_SHA',
  'RENDER_GIT_COMMIT',
  'RAILWAY_GIT_COMMIT_SHA',
  'HEROKU_BUILD_COMMIT',
  'HEROKU_SLUG_COMMIT',
]);

/** A commit as Phargus records it: 7 to 40 hexadecimal characters. */
const COMMIT_PATTERN = /^[0-9a-fA-F]{7,40}$/;

/** Whether `value` is 7 to 40 hexadecimal characters. */
export function isCommit(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && COMMIT_PATTERN.test(value);
}

/**
 * The commit read from the environment. `commit` is lowercase, or absent when no variable holds
 * one. `ignored` counts values that were set but are not 7 to 40 hexadecimal characters (0 or 1:
 * only the first non-empty variable is read), and `variable` names that variable.
 */
export type CommitReading = { commit?: string; ignored: number; variable?: string };

/**
 * Read the commit from the first non-empty variable of COMMIT_VARIABLES. Nothing is guessed: no
 * `git` is run and no `.git` is read, and a value that is not a commit is ignored and counted
 * without falling through to the next variable.
 */
export function readCommit(env: Readonly<Record<string, string | undefined>>): CommitReading {
  for (const variable of COMMIT_VARIABLES) {
    const value = env[variable];
    if (value === undefined || value === '') {
      continue;
    }
    return isCommit(value)
      ? { commit: value.toLowerCase(), ignored: 0, variable }
      : { ignored: 1, variable };
  }
  return { ignored: 0 };
}
