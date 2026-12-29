import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cleanup, tempDir } from '../../test/support.js';
import { addNextServerSourceMapsToTraces } from './next-server-source-maps.js';

// CORE-550: Next.js writes a .map next to every server chunk, but its file traces (which the
// standalone output and a Vercel function are packaged from) list the chunks without their maps,
// and a Turbopack build ignores `outputFileTracingIncludes` globs under .next. This build step,
// run from next.config's `compiler.runAfterProductionCompile`, adds each traced chunk's map to the
// trace and strips the map's sourcesContent.

afterAll(cleanup, 60_000);

const MAPPINGS = 'AAAA,CAAC';

function write(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function mapBody(source: string): string {
  return JSON.stringify({
    version: 3,
    sources: [source],
    sourcesContent: ['export const secret = "never shipped";'],
    names: [],
    mappings: MAPPINGS,
  });
}

/** A `.next` directory shaped like a Turbopack build: one page trace and the instrumentation's. */
function nextBuild(): string {
  const dist = join(tempDir('pharn-node-diagnostics-next-maps-'), '.next');
  const server = join(dist, 'server');
  write(join(server, 'app', 'boom', 'page.js'), '//# sourceMappingURL=page.js.map\n');
  write(join(server, 'app', 'boom', 'page.js.map'), mapBody('../../../../app/boom/page.tsx'));
  write(join(server, 'chunks', 'ssr', '[root]__a._.js'), '//# sourceMappingURL=a.map\n');
  write(join(server, 'chunks', 'ssr', '[root]__a._.js.map'), mapBody('../../../../lib/a.ts'));
  write(join(server, 'chunks', 'ssr', 'no-map._.js'), 'module.exports=[];\n');
  write(join(server, 'chunks', 'ssr', 'already._.js'), '');
  write(join(server, 'chunks', 'ssr', 'already._.js.map'), mapBody('../../../../lib/b.ts'));
  write(
    join(server, 'chunks', 'instrumentation._.js'),
    '//# sourceMappingURL=instrumentation._.js.map\n',
  );
  write(
    join(server, 'chunks', 'instrumentation._.js.map'),
    JSON.stringify({
      version: 3,
      sections: [
        {
          offset: { line: 0, column: 0 },
          map: JSON.parse(mapBody('../../../instrumentation.ts')) as unknown,
        },
      ],
    }),
  );
  write(join(dist, '..', 'node_modules', 'pkg', 'index.js'), '');
  write(join(dist, '..', 'node_modules', 'pkg', 'index.js.map'), mapBody('index.ts'));
  write(
    join(server, 'app', 'boom', 'page.js.nft.json'),
    JSON.stringify({
      version: 1,
      files: [
        '../../../../node_modules/pkg/index.js',
        '../../chunks/ssr/[root]__a._.js',
        '../../chunks/ssr/no-map._.js',
        '../../chunks/ssr/already._.js',
        '../../chunks/ssr/already._.js.map',
      ],
      fileHashes: ['h0', 'h1', 'h2', 'h3', 'h4'],
      symlinks: [],
      entryHash: 'e',
    }),
  );
  write(
    join(server, 'instrumentation.js.nft.json'),
    JSON.stringify({ version: 1, files: ['chunks/instrumentation._.js'] }),
  );
  return dist;
}

function trace(dist: string, name: string): { files: string[]; [key: string]: unknown } {
  return JSON.parse(readFileSync(join(dist, 'server', name), 'utf8')) as {
    files: string[];
    [key: string]: unknown;
  };
}

describe('addNextServerSourceMapsToTraces', () => {
  it("adds each traced server chunk's map, and the entry's, to its trace", async () => {
    const dist = nextBuild();
    await expect(addNextServerSourceMapsToTraces(dist)).resolves.toEqual({ traces: 2, maps: 3 });

    const page = trace(dist, 'app/boom/page.js.nft.json');
    expect(page.files).toEqual([
      '../../../../node_modules/pkg/index.js',
      '../../chunks/ssr/[root]__a._.js',
      '../../chunks/ssr/no-map._.js',
      '../../chunks/ssr/already._.js',
      '../../chunks/ssr/already._.js.map',
      'page.js.map',
      '../../chunks/ssr/[root]__a._.js.map',
    ]);
    // Everything else in the trace is kept as it was; the added files carry no hash.
    expect(page).toMatchObject({
      version: 1,
      fileHashes: ['h0', 'h1', 'h2', 'h3', 'h4'],
      symlinks: [],
      entryHash: 'e',
    });
    expect(trace(dist, 'instrumentation.js.nft.json').files).toEqual([
      'chunks/instrumentation._.js',
      'chunks/instrumentation._.js.map',
    ]);
  });

  it('strips sourcesContent from every map it adds and keeps the mappings', async () => {
    const dist = nextBuild();
    await addNextServerSourceMapsToTraces(dist);
    const chunkMap = JSON.parse(
      readFileSync(join(dist, 'server', 'chunks', 'ssr', '[root]__a._.js.map'), 'utf8'),
    ) as Record<string, unknown>;
    expect(chunkMap).toEqual({
      version: 3,
      sources: ['../../../../lib/a.ts'],
      names: [],
      mappings: MAPPINGS,
    });
    const sectioned = readFileSync(
      join(dist, 'server', 'chunks', 'instrumentation._.js.map'),
      'utf8',
    );
    expect(sectioned).toContain(MAPPINGS);
    expect(sectioned).not.toContain('never shipped');
    // A map the trace already listed is stripped too.
    expect(
      readFileSync(join(dist, 'server', 'chunks', 'ssr', 'already._.js.map'), 'utf8'),
    ).not.toContain('never shipped');
    // A map outside .next/server is neither added nor rewritten.
    expect(readFileSync(join(dist, '..', 'node_modules', 'pkg', 'index.js.map'), 'utf8')).toContain(
      'never shipped',
    );
  });

  it('adds nothing on a second run', async () => {
    const dist = nextBuild();
    await addNextServerSourceMapsToTraces(dist);
    const before = trace(dist, 'app/boom/page.js.nft.json');
    await expect(addNextServerSourceMapsToTraces(dist)).resolves.toEqual({ traces: 2, maps: 0 });
    expect(trace(dist, 'app/boom/page.js.nft.json')).toEqual(before);
  });

  it('fails the build on a directory that is not a Next.js build or a file that is not a trace', async () => {
    const empty = tempDir('pharn-node-diagnostics-next-maps-empty-');
    await expect(addNextServerSourceMapsToTraces(empty)).rejects.toThrow(/server/);

    const dist = nextBuild();
    writeFileSync(join(dist, 'server', 'broken.js.nft.json'), '{"files":"nope"}');
    await expect(addNextServerSourceMapsToTraces(dist)).rejects.toThrow(/broken\.js\.nft\.json/);
  });
});
