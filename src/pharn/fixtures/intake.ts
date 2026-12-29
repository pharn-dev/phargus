import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { repoRoot } from '../../../test/support.js';

export * from '../../../test/intake.js';

/** docs/schema/production-errors.v1.json or v2.json, parsed. */
export function readSchema(version: 1 | 2 = 1): Record<string, unknown> {
  return JSON.parse(
    readFileSync(
      join(repoRoot, 'docs', 'schema', `production-errors.v${String(version)}.json`),
      'utf8',
    ),
  ) as Record<string, unknown>;
}

/** Validates a body against that version's schema with ajv in strict mode, as pharn-app does. */
export function schemaErrors(body: unknown, version: 1 | 2 = 1): string[] {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  const validate = ajv.compile(readSchema(version));
  if (validate(body)) return [];
  return (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message ?? ''}`);
}
