import { open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { WindowRule } from '../collector/index.js';
import {
  BuiltinRuleId,
  createPluginRunner,
  eventLoopLagRule,
  gcPauseShareRule,
  heapGrowthRule,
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
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    if (size > MAX_RULE_FILE_BYTES) {
      throw new Error(`${String(size)} bytes is over the limit of 1 MiB`);
    }
    return await file.readFile('utf8');
  } finally {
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
  const descriptors: RuleDescriptor[] = [];
  for (const path of paths) {
    for (const rule of await loadRules(path)) {
      if (descriptors.some(({ id }) => id === rule.id)) {
        throw new Error(`${path}: rule "${rule.id}" is given more than once`);
      }
      descriptors.push(rule);
    }
  }

  const runner = createPluginRunner();
  for (const { id, source } of descriptors) {
    // Compiles the whole text but returns before any of it runs.
    const result = await runner.run(`return []; ${source}`, []);
    if (!result.ok) {
      await runner.close();
      throw new Error(`rule "${id}" cannot run: ${result.error.message}`);
    }
  }
  return {
    rules: descriptors.map(({ id, source }) => ({
      id,
      run: (windows) => runner.run(source, windows),
    })),
    close: () => runner.close(),
  };
}
