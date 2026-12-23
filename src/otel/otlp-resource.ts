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
 * The OpenTelemetry semantic-convention attribute for the revision of the source the emitter
 * runs: "The revision most often refers to a commit object in Git". Release candidate in the VCS
 * registry: https://opentelemetry.io/docs/specs/semconv/registry/attributes/vcs/
 */
export const REVISION_ATTRIBUTE = 'vcs.ref.head.revision';

/**
 * The revision resource attribute for one request's items: present only when every item carries
 * the same `commit`. A batch with no commit, or with items from processes that ran different
 * commits, gets none rather than one that is wrong for some of its items.
 */
export function revisionAttributes(items: readonly { commit?: string }[]): OtlpKeyValue[] {
  const commit = items[0]?.commit;
  if (commit === undefined || items.some((item) => item.commit !== commit)) {
    return [];
  }
  return [{ key: REVISION_ATTRIBUTE, value: { stringValue: commit } }];
}
