import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { root, repoRoot } from './generate.mjs';

// The skills are tested against the package they live next to: this builds the working tree, packs
// it and installs the tarball into a scratch application in the system's temporary folder. The
// tarball and the manifest go to agent-skills/.cache; the build writes the package's own dist/.
const compatibility = JSON.parse(await readFile(join(root, 'compatibility.json'), 'utf8'));
const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
if (pkg.name !== compatibility.packageName)
  throw new Error(
    'package.json names ' + pkg.name + '; compatibility.json expects ' + compatibility.packageName,
  );
const PROJECT_PREFIX = 'pharn-node-diagnostics-skills-';
const cache = join(root, '.cache');
const npmEnv = { ...process.env, npm_config_cache: join(cache, 'npm') };
// The application lives outside this repository: under it, Node would resolve the repository's own
// node_modules (isolated-vm among them) for a package the application does not have.
// mkdtemp gives it a name nobody else can have made first.
const manifestPath = join(cache, 'integration.json');
await mkdir(cache, { recursive: true });
// Only remove this tool's own scratch directory: the one the last run recorded.
try {
  const previous = JSON.parse(await readFile(manifestPath, 'utf8')).project;
  if (typeof previous === 'string' && basename(previous).startsWith(PROJECT_PREFIX))
    await rm(previous, { recursive: true, force: true });
} catch (error) {
  if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
}
const project = await mkdtemp(join(tmpdir(), PROJECT_PREFIX));
execFileSync('npm', ['run', 'build'], { cwd: repoRoot, stdio: 'inherit', env: npmEnv });
const packed = JSON.parse(
  execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', cache], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: npmEnv,
  }),
);
const tarball = join(cache, packed[0].filename);
await writeFile(
  join(project, 'package.json'),
  JSON.stringify(
    { name: 'pharn-node-diagnostics-integration-app', private: true, version: '1.0.0' },
    null,
    2,
  ) + '\n',
);
execFileSync(
  'npm',
  [
    'install',
    tarball,
    '--legacy-peer-deps',
    '--omit=optional',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
  ],
  { cwd: project, stdio: 'inherit', env: npmEnv },
);
// isolated-vm is an optional peer of the package, needed here for the sandbox rule tests. It is
// native, so it is installed (and built) for the Node version that runs the tests.
execFileSync('npm', ['install', 'isolated-vm@^6.1.0', '--no-audit', '--no-fund'], {
  cwd: project,
  stdio: 'inherit',
  env: npmEnv,
});
const manifest = {
  schemaVersion: 1,
  project,
  tarball,
  packageVersion: pkg.version,
  nodeVersion: process.versions.node,
  tarballSha256: createHash('sha256')
    .update(await readFile(tarball))
    .digest('hex'),
};
await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
process.stdout.write(JSON.stringify(manifest, null, 2) + '\n');
