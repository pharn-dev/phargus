/**
 * Variables 0.9.0 read for a link to a hosted service, removed in 0.10.0 (CORE-1928). A deployment that
 * still sets one is told once, at start, that it does nothing.
 */
const REMOVED_VARIABLES = [
  'PHARN_NODE_DIAGNOSTICS_PHARN_KEY',
  'PHARN_NODE_DIAGNOSTICS_PHARN_PREVIEW_KEY',
  'PHARN_NODE_DIAGNOSTICS_PHARN_URL',
  'PHARN_NODE_DIAGNOSTICS_PHARN_SCHEMA_VERSION',
  'PHARN_NODE_DIAGNOSTICS_PHARN_MESSAGES',
  'PHARN_NODE_DIAGNOSTICS_PHARN_CONTENT_URL',
  'PHARN_NODE_DIAGNOSTICS_OBSERVATORY',
  'PHARN_NODE_DIAGNOSTICS_OBSERVATORY_URL',
] as const;

/** One warning naming the removed variables set in `env`, never their values; undefined without one. */
export function removedVariablesWarning(env: NodeJS.ProcessEnv): string | undefined {
  // An empty variable counts as unset, as it did in 0.9.0.
  const set = REMOVED_VARIABLES.filter((name) => env[name]);
  if (set.length === 0) return undefined;
  return `warning: ${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} not used: the hosted link was removed in 0.10.0`;
}
