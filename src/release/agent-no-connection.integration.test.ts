import { appendFileSync, cpSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, repoRoot, tempDir } from '../../test/support.js';

// CORE-524 / decision 0001 point 4: the built agent entry holds no code that opens a connection.
// Every built agent file (dist/esm/agent/** and dist/cjs/agent/**) is read: no `fetch(`, no
// `undici` except in the names of its diagnostics channels, no `WebSocket`, no `node:net`, `node:tls`,
// `node:dgram`, `node:http2` or `node:child_process` (a spawned process could open a connection). The
// agent imports `node:http` and
// `node:https` only for the `Server` class (request tracing patches its `emit`) and `OutgoingMessage`
// (backpressure probes patch its `write`): any other name taken from them — `request`, `get`,
// `Agent` — fails. It is a regression guard, not a proof: indirect access can pass it (decision 0003).

/** Words that only connection code uses. */
const FORBIDDEN_TEXT: readonly RegExp[] = [
  /\bfetch\s*\(/,
  // `undici:request:…` is a diagnostics channel the agent subscribes to (CORE-1134): a name, not code.
  /\bundici\b(?!:request:)/,
  /\bWebSocket\b/,
  /\bXMLHttpRequest\b/,
  /\bEventSource\b/,
];
/**
 * Modules that open sockets, or processes that could, with or without `node:`. `http` and `https`
 * are listed for their bare form; `node:http` and `node:https` have the allow-list below.
 */
const FORBIDDEN_MODULES: ReadonlySet<string> = new Set([
  'net',
  'tls',
  'dgram',
  'http2',
  'http',
  'https',
  'undici',
  'child_process',
]);
const HTTP_MODULES: ReadonlySet<string> = new Set(['node:http', 'node:https']);
const ALLOWED_HTTP_NAMES: ReadonlySet<string> = new Set(['Server', 'OutgoingMessage']);

/** Every connection-opening use the scanner finds in one built file's text. */
export function connectionCode(text: string): string[] {
  const found: string[] = [];
  for (const pattern of FORBIDDEN_TEXT) {
    if (pattern.test(text)) found.push(`text ${String(pattern)}`);
  }
  const specifiers = [
    ...text.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g),
    ...text.matchAll(/\bimport\s*['"]([^'"]+)['"]/g),
    ...text.matchAll(/\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
  ].map((match) => match[1] ?? '');
  for (const specifier of specifiers) {
    const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
    if (FORBIDDEN_MODULES.has(bare) && !HTTP_MODULES.has(specifier)) {
      found.push(`module ${specifier}`);
    }
  }
  // ESM: `import { Server as HttpServer } from 'node:http'` — only named imports of allowed names.
  for (const match of text.matchAll(/\bimport\s+([^;]*?)\s+from\s*['"](node:https?)['"]/g)) {
    const clause = match[1] ?? '';
    const named = /^\{([^}]*)\}$/.exec(clause.trim());
    if (named === null) {
      found.push(`import ${clause} from ${match[2] ?? ''}`);
      continue;
    }
    for (const part of (named[1] ?? '').split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0] ?? '';
      if (name !== '' && !ALLOWED_HTTP_NAMES.has(name)) found.push(`${match[2] ?? ''} ${name}`);
    }
  }
  // CommonJS: `const node_http_1 = require("node:http")`, then every `node_http_1.<name>`.
  for (const match of text.matchAll(
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"](node:https?)['"]\s*\)/g,
  )) {
    const binding = match[1] ?? '';
    for (const use of text.matchAll(
      new RegExp(`\\b${binding.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b(.?)([\\w$]*)`, 'g'),
    )) {
      const offset = use.index;
      const declaration = text.slice(Math.max(0, offset - 6), offset + binding.length + 3);
      if (/(?:const|let|var)\s/.test(declaration)) continue;
      if (use[1] !== '.' || !ALLOWED_HTTP_NAMES.has(use[2] ?? '')) {
        found.push(`${match[2] ?? ''} ${binding}${use[1] ?? ''}${use[2] ?? ''}`);
      }
    }
  }
  return found;
}

function builtFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith('.js'))
      files.push(join(entry.parentPath, entry.name));
  }
  return files;
}

/** Every connection-opening use in one built file, as `<file>: <what>`. */
function connectionCodeIn(file: string): string[] {
  return connectionCode(readFileSync(file, 'utf8')).map((what) => `${file}: ${what}`);
}

afterAll(cleanup, 60_000);

describe('the built agent holds no code that opens a connection', () => {
  for (const format of ['esm', 'cjs']) {
    it(`dist/${format}/agent/**`, () => {
      const files = builtFiles(join(repoRoot, 'dist', format, 'agent'));
      expect(files.length).toBeGreaterThan(20);
      const found = files.flatMap(connectionCodeIn);
      expect(found).toEqual([]);
      // The agent's two node:http users are read, so the allow-list above is exercised.
      const http = files.filter((file) => /node:http/.test(readFileSync(file, 'utf8')));
      expect(http.length).toBe(2);
    });
  }

  // CORE-1928: the Next.js hook used to send. It reaches the agent's files alone, read above.
  for (const format of ['esm', 'cjs']) {
    it(`dist/${format}/nextjs/** imports agent files only and opens no connection`, () => {
      const files = builtFiles(join(repoRoot, 'dist', format, 'nextjs'));
      expect(files).toHaveLength(1);
      expect(files.flatMap(connectionCodeIn)).toEqual([]);
      const imported = files.flatMap((file) =>
        [
          ...readFileSync(file, 'utf8').matchAll(/(?:\bfrom\s*|\brequire\()\s*['"]([^'"]+)['"]/g),
        ].map((match) => match[1]),
      );
      expect(imported.sort()).toEqual(['../agent/capture-error.js', '../agent/record-route.js']);
    });
  }

  // A test of the two tests above: the same scan, over a copy of the built agent with one import added.
  for (const [format, specifier, planted] of [
    ['esm', 'node:child_process', "import { spawn } from 'node:child_process';"],
    ['esm', 'child_process', "import { spawn } from 'child_process';"],
    ['cjs', 'node:child_process', 'const cp = require("node:child_process");'],
    ['cjs', 'child_process', 'const cp = require("child_process");'],
  ] as const) {
    it(`fails on ${specifier} planted in dist/${format}/agent`, () => {
      const dir = tempDir('pharn-node-diagnostics-planted-agent-');
      cpSync(join(repoRoot, 'dist', format, 'agent'), dir, { recursive: true });
      const files = builtFiles(dir);
      const file = join(dir, 'context.js');
      // appendFileSync creates a missing file, so the target must be one of the copied built files.
      expect(files).toContain(file);
      expect(files.flatMap(connectionCodeIn)).toEqual([]);
      appendFileSync(file, `\n${planted}\n`);
      expect(files.flatMap(connectionCodeIn)).toEqual([`${file}: module ${specifier}`]);
    });
  }

  it('the scanner finds each kind of connection code it looks for', () => {
    const cases: [string, string][] = [
      ['await fetch(url)', 'fetch'],
      ["import { request } from 'node:http';", 'request'],
      ["import * as http from 'node:https';", 'import'],
      ["import net from 'node:net';", 'node:net'],
      ['const tls = require("node:tls");', 'node:tls'],
      ['const x = await import("node:dgram");', 'node:dgram'],
      ["import { Agent } from 'undici';", 'undici'],
      ['new WebSocket(url)', 'WebSocket'],
      ['const node_http_1 = require("node:http");\n(0, node_http_1.request)(u);', 'request'],
      ['const node_http_1 = require("node:http");\nconst h = node_http_1;', 'node_http_1'],
    ];
    for (const [source, what] of cases) {
      expect(connectionCode(source).join('\n'), source).toContain(what);
    }
    expect(
      connectionCode(
        'import { Server as HttpServer } from \'node:http\';\nconst node_https_1 = require("node:https");\npatch(node_https_1.Server.prototype);',
      ),
    ).toEqual([]);
  });

  it('the names of the undici diagnostics channels pass, and an import beside them still fails', () => {
    const channels =
      "subscribe('undici:request:create', f);\nsubscribe('undici:request:error', f);";
    expect(connectionCode(channels)).toEqual([]);
    for (const code of ["import 'undici';", 'require("undici");', "import('undici:other');"]) {
      expect(connectionCode(`${channels}\n${code}`).join('\n'), code).toContain('undici');
    }
  });
});
