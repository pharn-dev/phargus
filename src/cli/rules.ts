import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { buffer } from 'node:stream/consumers';
import type { WindowRule } from '../collector/index.js';
import {
  BuiltinRuleId,
  createPluginRunner,
  eventLoopLagRule,
  gcPauseShareRule,
  heapGrowthRule,
  RuleErrorCode,
  type RuleDescriptor,
} from '../plugin-runner/index.js';

/** The same limit as `loadRulesDirectory`: the text sits in this process and crosses IPC each run. */
const MAX_RULE_FILE_BYTES = 1024 * 1024;

/** The bundled rules a `.json` file can name. Each factory checks its own parameters. */
const BUNDLED: Record<string, (params?: Record<string, number>) => RuleDescriptor> = {
  [BuiltinRuleId.EVENT_LOOP_LAG]: eventLoopLagRule,
  [BuiltinRuleId.HEAP_GROWTH]: heapGrowthRule,
  [BuiltinRuleId.GC_PAUSE_SHARE]: gcPauseShareRule,
};

export type OpenedRules = {
  readonly rules: readonly WindowRule[];
  /** Stops the sandbox. Never rejects. */
  close(): Promise<void>;
};

async function readRuleFile(path: string): Promise<string> {
  // Non-blocking: opening a FIFO would wait for a writer. Windows has no such flag (`|` makes it 0).
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) {
      throw new Error('not a regular file');
    }
    // `end` is inclusive, so this reads one byte past the limit at most, even if the file grows.
    const bytes = await buffer(file.createReadStream({ end: MAX_RULE_FILE_BYTES }));
    if (bytes.length > MAX_RULE_FILE_BYTES) {
      throw new Error('over the limit of 1 MiB');
    }
    // Without a byte order mark, which JSON.parse refuses.
    return bytes.toString('utf8').replace(/^\uFEFF/, '');
  } finally {
    // The stream closes the file too; a second close does nothing.
    await file.close();
  }
}

/** The bundled rules named by a `.json` file: an object from rule id to parameters. */
function parseBundled(text: string): RuleDescriptor[] {
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('must hold an object from bundled rule id to parameters');
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw new Error('names no rule');
  }
  return entries.map(([id, params]) => {
    const build = Object.hasOwn(BUNDLED, id) ? BUNDLED[id] : undefined;
    if (build === undefined) {
      const known = Object.keys(BUNDLED).join(', ');
      throw new Error(`unknown bundled rule "${id}"; expected one of ${known}`);
    }
    return build(params as Record<string, number>);
  });
}

/** The rules of one file: `.js` is one rule's text, `.json` names bundled rules. */
async function loadRules(path: string): Promise<RuleDescriptor[]> {
  const extension = extname(path);
  try {
    if (extension === '.js') {
      return [{ id: basename(path, extension), source: await readRuleFile(path) }];
    }
    if (extension === '.json') {
      return parseBundled(await readRuleFile(path));
    }
    throw new Error('expected a .js or .json file');
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`, { cause: error });
  }
}

/**
 * Reads every rule and compiles it in the sandbox, so a bad rule or a missing `isolated-vm` fails
 * at start. Rule text is never evaluated in this process. Rejects with the reason.
 */
export async function openRules(paths: readonly string[]): Promise<OpenedRules> {
  const loaded: (RuleDescriptor & { path: string })[] = [];
  for (const path of paths) {
    for (const rule of await loadRules(path)) {
      if (loaded.some(({ id }) => id === rule.id)) {
        throw new Error(`${path}: rule "${rule.id}" is given more than once`);
      }
      loaded.push({ ...rule, path });
    }
  }

  const runner = createPluginRunner();
  for (const { path, id, source } of loaded) {
    // Compiles the whole text and returns before the rule's own code. Text that closes the wrapper
    // function early can still run here, inside the isolate like any run. The prefix has its own
    // line because an HTML-like comment (`-->`) is one only at the start of a line.
    let result = await runner.run(`return [];\n${source}`, []);
    if (!result.ok && result.error.code === RuleErrorCode.COMPILE_ERROR) {
      // Again without the prefix, for the position in the file: the prefix moves it down a line.
      // Nothing runs, because the bare text does not compile either.
      result = await runner.run(source, []);
    }
    if (!result.ok) {
      await runner.close();
      throw new Error(`${path}: rule "${id}" cannot run: ${result.error.message}`);
    }
  }
  return {
    rules: loaded.map(({ id, source }) => ({
      id,
      run: (windows) => runner.run(source, windows),
    })),
    close: () => runner.close(),
  };
}
