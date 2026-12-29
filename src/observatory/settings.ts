import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { readCommit } from '../agent/commit.js';
import {
  PHARN_KEY_VARIABLE,
  PHARN_SCHEMA_VERSION_VARIABLE,
  PHARN_URL_VARIABLE,
} from '../pharn/in-process.js';
import { schemaVersionOf, type PharnSchemaVersion } from '../pharn/payload.js';
import { createPharnSender } from '../pharn/sender.js';
import { REPO_SUBDIR_VARIABLE } from '../shared/repo-subdir.js';
import { reasonOf } from './report.js';

/** The app's directory, when it is not the working directory. `pharn-node-diagnostics serve` reads it too. */
const REPO_ROOT_VARIABLE = 'PHARN_NODE_DIAGNOSTICS_REPO_ROOT';

/** What the worker needs, read once from the environment. Structured-cloneable. */
export type ObservatorySettings = {
  key: string;
  url?: string;
  schemaVersion: PharnSchemaVersion;
  commit?: string;
  repoRoot: string;
  repoSubdir?: string;
};

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    // Missing or not readable: the caller warns either way.
    return false;
  }
}

function repoRootOf(value: string | undefined, cwd: string, warn: (message: string) => void) {
  if (!value) return cwd;
  const root = resolve(cwd, value);
  if (isDirectory(root)) return root;
  warn(
    `warning: ${REPO_ROOT_VARIABLE} is not a directory that can be read; using the working directory`,
  );
  return cwd;
}

/**
 * The settings in `env`, or undefined when nothing may be sent: no key, or a key, address or schema
 * version that cannot be used. Each says so in one line that names the variable, never its value. It
 * opens no connection. A usable key marks the process as having one (`createPharnSender`).
 */
export function readSettings(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  report: (message: string) => void,
): ObservatorySettings | undefined {
  const key = env[PHARN_KEY_VARIABLE];
  if (!key) {
    report(`${PHARN_KEY_VARIABLE} is not set: the observatory is off and nothing is sent`);
    return undefined;
  }
  const url = env[PHARN_URL_VARIABLE];
  const address = url ? { url } : {};
  let schemaVersion: PharnSchemaVersion;
  try {
    schemaVersion = schemaVersionOf(env[PHARN_SCHEMA_VERSION_VARIABLE]);
    createPharnSender({ key, ...address });
  } catch (error) {
    report(
      `cannot use ${PHARN_KEY_VARIABLE}, ${PHARN_URL_VARIABLE} or ${PHARN_SCHEMA_VERSION_VARIABLE}: ${reasonOf(error)}`,
    );
    return undefined;
  }
  const { commit } = readCommit(env);
  const repoSubdir = env[REPO_SUBDIR_VARIABLE];
  return {
    key,
    ...address,
    schemaVersion,
    ...(commit === undefined ? {} : { commit }),
    repoRoot: repoRootOf(env[REPO_ROOT_VARIABLE], cwd, report),
    ...(repoSubdir ? { repoSubdir } : {}),
  };
}
