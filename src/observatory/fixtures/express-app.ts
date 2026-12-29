import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { repoRoot, tempDir } from '../../../test/support.js';

/** The interface is erased by the build, so a built line is not the source's line. */
const SOURCE = `import express from 'express';
import type { AddressInfo } from 'node:net';

interface Order {
  id: string;
  total: number;
}

function loadOrder(id: string): Order {
  const sessionSecret = 'hunter2-session-secret';
  throw new RangeError(\`cannot load order \${id} with \${sessionSecret}\`);
}

const app = express();
app.get('/health', (_req, res) => {
  res.send('ok');
});
app.get('/orders/:id', (req) => {
  setImmediate(() => loadOrder(req.params.id));
});
const server = app.listen(0, '127.0.0.1', () => {
  console.error('port', (server.address() as AddressInfo).port);
});
`;

export type ExpressApp = {
  root: string;
  /** The built entry, relative to `root`. */
  entry: string;
  /** Where src/server.ts throws. */
  throwLine: number;
};

/**
 * An Express app in its own directory, built from TypeScript with a source map, with Pharn Node Diagnostics and
 * Express in its node_modules. `GET /orders/:id` throws outside Express, so the process crashes.
 */
export function writeExpressApp(format: 'esm' | 'cjs', firstLine = ''): ExpressApp {
  const root = realpathSync(tempDir('pharn-node-diagnostics-observatory-app-'));
  const source = firstLine === '' ? SOURCE : `${firstLine}\n${SOURCE}`;
  const built = ts.transpileModule(source, {
    fileName: 'server.ts',
    compilerOptions: {
      module: format === 'esm' ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      sourceMap: true,
    },
  });
  const map = JSON.parse(built.sourceMapText ?? '') as { sources: string[] };
  map.sources = ['../src/server.ts'];
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'app', type: format === 'esm' ? 'module' : 'commonjs' }),
  );
  for (const [file, text] of [
    ['src/server.ts', source],
    ['dist/server.js', built.outputText],
    ['dist/server.js.map', JSON.stringify(map)],
  ] as const) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  for (const [name, target] of [
    ['express', join(repoRoot, 'node_modules', 'express')],
    ['pharn-node-diagnostics', repoRoot],
  ] as const) {
    symlinkSync(target, join(root, 'node_modules', name), 'junction');
  }
  const throwLine = source.split('\n').findIndex((line) => line.includes('throw new')) + 1;
  return { root, entry: join('dist', 'server.js'), throwLine };
}
