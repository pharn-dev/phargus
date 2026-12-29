import { isCommit } from '../agent/commit.js';
import { looksLikeSecret } from '../shared/looks-like-secret.js';
import type { OtlpKeyValue, OtlpProfile } from './otlp-types.js';

/**
 * `value`, or `default` when absent. Throws a TypeError for anything that is not a profile, so a
 * misspelled `metadata` never sends paths and host names.
 */
export function requireOtlpProfile(value: unknown): OtlpProfile {
  if (value === undefined) return 'default';
  if (value !== 'default' && value !== 'metadata') {
    throw new TypeError("profile must be 'default' or 'metadata'");
  }
  return value;
}

/**
 * `service.name` (default `pharn-node-diagnostics`) and `service.version`. The `metadata` profile leaves out a
 * version that looks like a random token and is not a commit; the name is sent as set.
 */
export function serviceAttributes(
  options: { serviceName?: string; serviceVersion?: string | undefined },
  profile: OtlpProfile,
): OtlpKeyValue[] {
  const version = options.serviceVersion;
  const name = {
    key: 'service.name',
    value: { stringValue: options.serviceName ?? 'pharn-node-diagnostics' },
  };
  const hidden =
    version === undefined ||
    (profile === 'metadata' && !isCommit(version) && looksLikeSecret(version));
  return hidden ? [name] : [name, { key: 'service.version', value: { stringValue: version } }];
}

/**
 * The OpenTelemetry semantic-convention attribute for the revision of the source the emitter
 * runs: "The revision most often refers to a commit object in Git". Release candidate in the VCS
 * registry: https://opentelemetry.io/docs/specs/semconv/registry/attributes/vcs/
 */
export const REVISION_ATTRIBUTE = 'vcs.ref.head.revision';

/**
 * The revision resource attribute for one request's items: present only when every item carries
 * the same `commit`. A batch with no commit, or with items from processes that ran different
 * commits, gets none rather than one that is wrong for some of its items. With the `metadata`
 * profile a value that is not a commit is left out too: an item handed straight to an exporter has
 * not been through the collector, which checks it.
 */
export function revisionAttributes(
  items: readonly { commit?: string }[],
  profile: OtlpProfile = 'default',
): OtlpKeyValue[] {
  const commit = items[0]?.commit;
  if (commit === undefined || items.some((item) => item.commit !== commit)) {
    return [];
  }
  if (profile === 'metadata' && !isCommit(commit)) return [];
  return [{ key: REVISION_ATTRIBUTE, value: { stringValue: commit } }];
}
