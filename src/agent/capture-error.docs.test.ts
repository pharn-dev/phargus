import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '../../test/support.js';
import { HANDLED_ERRORS_PER_SECOND } from './capture-error.js';

// AC-4 (CORE-521): docs/API.md describes `captureError` and the three recipes for calling it.

function agentSection(doc: string): string {
  const start = doc.indexOf('## `pharn-node-diagnostics/agent`');
  const end = doc.indexOf('\n## ', start + 1);
  return start === -1 ? '' : doc.slice(start, end === -1 ? undefined : end);
}

describe('docs/API.md — captureError', () => {
  it('AC-4: the agent section describes captureError and the Express, Fastify and Next.js recipes', () => {
    const section = agentSection(readFileSync(join(repoRoot, 'docs', 'API.md'), 'utf8'));
    expect(section).toContain('`captureError`');
    expect(section).toContain('`handled`');
    expect(section).toContain(
      `${String(HANDLED_ERRORS_PER_SECOND)} handled error lines per second`,
    );
    expect(section).toContain('dropped.errors');
    // Express error middleware, Fastify plugin, Next.js instrumentation onRequestError.
    expect(section).toMatch(/\(err, req, res, next\)/);
    expect(section).toContain('pharn-node-diagnostics/express');
    expect(section).toContain(
      "import { pharnNodeDiagnosticsPlugin } from 'pharn-node-diagnostics/fastify'",
    );
    expect(section).toContain('app.register(pharnNodeDiagnosticsPlugin)');
    expect(section).toContain('instrumentation.ts');
    expect(section).toContain('onRequestError');
    expect(section).toContain("process.env.NEXT_RUNTIME === 'nodejs'");
    for (const example of ['examples/express-app', 'examples/fastify-app', 'examples/nextjs-app']) {
      expect(section).toContain(example);
    }
  });
});
