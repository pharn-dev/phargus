import { OTEL_RESOURCE_VARIABLE, readOtelEnv } from './otel-env.js';

/** The variable that names the commit the process runs. It wins over every other source. */
export const COMMIT_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_COMMIT';

/**
 * The variables that hold a commit and nothing else, in order: `PHARN_NODE_DIAGNOSTICS_COMMIT`, then those that
 * hosting platforms set in the running process to the full sha of the deployed commit
 * (`readCommit` reads `OTEL_RESOURCE_ATTRIBUTES` between the two). Each platform variable is listed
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

/** A commit as Pharn Node Diagnostics records it: 7 to 40 hexadecimal characters. */
const COMMIT_PATTERN = /^[0-9a-fA-F]{7,40}$/;

/** Whether `value` is 7 to 40 hexadecimal characters. */
export function isCommit(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && COMMIT_PATTERN.test(value);
}

/**
 * The commit read from the environment. `commit` is lowercase, or absent when nothing holds one.
 * `variable` names the source that decided, and `ignored` is 1 when its value is not 7 to 40
 * hexadecimal characters, else 0. `problem` says why `OTEL_RESOURCE_ATTRIBUTES` was discarded,
 * without quoting it.
 */
export type CommitReading = {
  commit?: string;
  ignored: number;
  variable?: string;
  problem?: string;
};

const OTEL_REVISION = `the revision in ${OTEL_RESOURCE_VARIABLE}`;

function readingOf(variable: string, value: string): CommitReading {
  return isCommit(value)
    ? { commit: value.toLowerCase(), ignored: 0, variable }
    : { ignored: 1, variable };
}

/**
 * Read the commit from `PHARN_NODE_DIAGNOSTICS_COMMIT`, else the revision in `OTEL_RESOURCE_ATTRIBUTES`, else the
 * first non-empty platform variable. Nothing is guessed: no `git` is run and no `.git` is read. A
 * variable that does not hold a commit is ignored and counted without falling through to the next.
 * The revision may name something else (`HEAD`, `123`): one that is not a commit gives way to the
 * platform variables and is counted only when none is set. An invalid list holds none.
 */
export function readCommit(env: Readonly<Record<string, string | undefined>>): CommitReading {
  const own = env[COMMIT_VARIABLE];
  if (own) return readingOf(COMMIT_VARIABLE, own);
  const { revision, problem } = readOtelEnv(env);
  const otel = revision === undefined ? undefined : readingOf(OTEL_REVISION, revision);
  if (otel?.commit !== undefined) return otel;
  const reported = problem === undefined ? {} : { problem };
  for (const variable of COMMIT_VARIABLES) {
    const value = env[variable];
    if (value) return { ...readingOf(variable, value), ...reported };
  }
  return otel ?? { ignored: 0, ...reported };
}
