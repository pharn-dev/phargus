// Sandbox child process entry. Runs one user rule per fresh isolated-vm isolate.
// Erasable TypeScript syntax only (and `import type` only): this file runs from
// source under Node's type stripping as well as from the compiled builds.
import type { ReadyMessage, RunReply, RunRequest } from '../sandbox-process.js';
import type { RuleFinding, RuleRunResult } from '../rule-result.js';

type IvmScript = { run(context: unknown, options: { timeout: number }): Promise<unknown> };
type IvmIsolate = {
  readonly isDisposed: boolean;
  compileScript(code: string, options: { lineOffset: number }): Promise<IvmScript>;
  createContext(): Promise<{
    global: { set(name: string, value: unknown): Promise<void> };
  }>;
  dispose(): void;
};
type IvmModule = { Isolate: new (options: { memoryLimit: number }) => IvmIsolate };

let ivmPromise: Promise<IvmModule> | undefined;

function loadIvm(specifier: string): Promise<IvmModule> {
  if (ivmPromise === undefined) {
    const attempt = (async (): Promise<IvmModule> => {
      const loaded = (await import(specifier)) as { default?: IvmModule } & IvmModule;
      return loaded.default ?? loaded;
    })();
    ivmPromise = attempt;
    attempt.catch(() => {
      // Do not memoise a failed load; the caller reports the error.
      if (ivmPromise === attempt) {
        ivmPromise = undefined;
      }
    });
  }
  return ivmPromise;
}

/** Error messages longer than this (a rule can throw any string) are cut before crossing IPC. */
const MAX_ERROR_MESSAGE_CHARS = 4096;

function failure(code: string, message: string): RuleRunResult {
  const text =
    message.length > MAX_ERROR_MESSAGE_CHARS
      ? `${message.slice(0, MAX_ERROR_MESSAGE_CHARS)}… (${String(message.length)} characters)`
      : message;
  return { ok: false, error: { code, message: text } } as RuleRunResult;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseFindingsLocal(value: unknown, maxFindings: number): RuleFinding[] | string {
  if (!Array.isArray(value)) {
    return 'the rule must return an array of findings';
  }
  if (value.length > maxFindings) {
    return `the rule returned ${String(value.length)} findings, over the limit of ${String(maxFindings)} (maxFindings)`;
  }
  const findings: RuleFinding[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return 'every finding must be an object';
    }
    const { windowStart, message } = item as Record<string, unknown>;
    if (typeof windowStart !== 'number' || !Number.isSafeInteger(windowStart)) {
      return 'every finding needs an integer windowStart';
    }
    if (typeof message !== 'string') {
      return 'every finding needs a string message';
    }
    findings.push({ windowStart, message });
  }
  return findings;
}

function tooLarge(size: number, maxResultBytes: number): RuleRunResult {
  return failure(
    'PHARN_NODE_DIAGNOSTICS_RULE_INVALID_RESULT',
    `the rule result is at least ${String(size)} bytes of JSON, over the limit of ` +
      `${String(maxResultBytes)} (maxResultBytes)`,
  );
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

async function runRule(request: RunRequest): Promise<RuleRunResult> {
  let ivm: IvmModule;
  try {
    ivm = await loadIvm(request.isolatedVmModule);
  } catch (error) {
    return failure(
      'PHARN_NODE_DIAGNOSTICS_ISOLATED_VM_MISSING',
      `isolated-vm could not be loaded (${request.isolatedVmModule}: ${messageOf(error)}). ` +
        'pharn-node-diagnostics/plugin-runner needs it: install it with `npm install isolated-vm` ' +
        '(an optional peer dependency of pharn-node-diagnostics, 6.x).',
    );
  }

  const isolate = new ivm.Isolate({ memoryLimit: request.memoryLimitMb });
  try {
    const context = await isolate.createContext();
    await context.global.set('__pharnNodeDiagnosticsInput', request.windowsJson);
    // An oversized result is measured inside the isolate and only its length crosses over, so it
    // never reaches this process's heap, let alone the host's.
    const code =
      '"use strict"; const __pharnNodeDiagnosticsRule = (function (windows) {\n' +
      request.source +
      '\n}); const __pharnNodeDiagnosticsOut = JSON.stringify(__pharnNodeDiagnosticsRule(JSON.parse(__pharnNodeDiagnosticsInput)));' +
      ` (typeof __pharnNodeDiagnosticsOut === 'string' && __pharnNodeDiagnosticsOut.length > ${String(request.maxResultBytes)})` +
      ' ? __pharnNodeDiagnosticsOut.length : __pharnNodeDiagnosticsOut;';

    let script: IvmScript;
    try {
      // The wrapper is one line: positions are the rule text's own.
      script = await isolate.compileScript(code, { lineOffset: -1 });
    } catch (error) {
      return failure('PHARN_NODE_DIAGNOSTICS_RULE_COMPILE_ERROR', messageOf(error));
    }

    const startedAt = process.hrtime.bigint();
    let output: unknown;
    try {
      output = await script.run(context, { timeout: request.timeoutMs });
    } catch (error) {
      const message = messageOf(error);
      if (isolate.isDisposed) {
        return failure(
          'PHARN_NODE_DIAGNOSTICS_RULE_MEMORY_LIMIT',
          `the rule exceeded the ${request.memoryLimitMb} MB memory limit (${message})`,
        );
      }
      const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      if (/timed out/i.test(message) && elapsedMs >= request.timeoutMs) {
        return failure(
          'PHARN_NODE_DIAGNOSTICS_RULE_TIMEOUT',
          `the rule exceeded the ${request.timeoutMs} ms timeout`,
        );
      }
      return failure('PHARN_NODE_DIAGNOSTICS_RULE_THREW', message);
    }

    if (typeof output === 'number' && Number.isSafeInteger(output) && output > 0) {
      return tooLarge(output, request.maxResultBytes);
    }
    if (typeof output !== 'string') {
      return failure(
        'PHARN_NODE_DIAGNOSTICS_RULE_INVALID_RESULT',
        'the rule did not return a JSON-serialisable value',
      );
    }
    const bytes = Buffer.byteLength(output, 'utf8');
    if (bytes > request.maxResultBytes) {
      return tooLarge(bytes, request.maxResultBytes);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(output);
    } catch (error) {
      return failure(
        'PHARN_NODE_DIAGNOSTICS_RULE_INVALID_RESULT',
        `the rule result is not valid JSON: ${messageOf(error)}`,
      );
    }
    const findings = parseFindingsLocal(parsed, request.maxFindings);
    if (typeof findings === 'string') {
      return failure('PHARN_NODE_DIAGNOSTICS_RULE_INVALID_RESULT', findings);
    }
    return { ok: true, findings };
  } catch (error) {
    if (isolate.isDisposed) {
      return failure(
        'PHARN_NODE_DIAGNOSTICS_RULE_MEMORY_LIMIT',
        `the rule exceeded the ${request.memoryLimitMb} MB memory limit`,
      );
    }
    return failure('PHARN_NODE_DIAGNOSTICS_RULE_THREW', messageOf(error));
  } finally {
    if (!isolate.isDisposed) {
      isolate.dispose();
    }
  }
}

function isRunRequest(value: unknown): value is RunRequest {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    v['type'] === 'run' &&
    typeof v['id'] === 'number' &&
    typeof v['source'] === 'string' &&
    typeof v['windowsJson'] === 'string' &&
    typeof v['timeoutMs'] === 'number' &&
    typeof v['memoryLimitMb'] === 'number' &&
    typeof v['isolatedVmModule'] === 'string' &&
    isPositiveInteger(v['maxFindings']) &&
    isPositiveInteger(v['maxResultBytes'])
  );
}

// Load isolated-vm (its specifier is the first argument) before the host times a run, then say so,
// so a run's watchdog does not count start-up. A failed load is not memoised: the first request
// loads again and reports PHARN_NODE_DIAGNOSTICS_ISOLATED_VM_MISSING itself, so nothing is lost here.
const preload = process.argv[2];
void (preload === undefined ? Promise.resolve() : loadIvm(preload).catch(() => undefined)).then(
  () => {
    const ready: ReadyMessage = { type: 'ready' };
    // A failed send means the host is gone; 'disconnect' then ends this process.
    process.send?.(ready, () => undefined);
  },
);

let queue: Promise<void> = Promise.resolve();

process.on('message', (message: unknown) => {
  if (!isRunRequest(message)) {
    process.stderr.write('pharn-node-diagnostics sandbox: ignored a malformed request\n');
    return;
  }
  const request = message;
  queue = queue.then(async () => {
    let result: RuleRunResult;
    try {
      result = await runRule(request);
    } catch (error) {
      result = failure('PHARN_NODE_DIAGNOSTICS_RULE_THREW', messageOf(error));
    }
    const reply: RunReply = { type: 'result', id: request.id, result };
    if (process.send === undefined) {
      process.stderr.write('pharn-node-diagnostics sandbox: no IPC channel to reply on\n');
      process.exit(1);
      return;
    }
    process.send(reply, (error: Error | null) => {
      if (error !== null) {
        process.stderr.write(
          `pharn-node-diagnostics sandbox: failed to send reply: ${error.message}\n`,
        );
        process.exit(1);
      }
    });
  });
});

// Ctrl-C and a service manager's stop signal the whole process group. The host decides when the
// sandbox ends (it disconnects, or sends SIGKILL), so a run in flight is not reported as a crash.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => undefined);
}

// Not process.exit(): it waits for the isolate's thread, and a rule can be stuck in a V8 call that
// the timeout cannot interrupt. The host is gone or closing, so there is nothing left to flush.
process.on('disconnect', () => {
  process.kill(process.pid, 'SIGKILL');
});

process.on('uncaughtException', (error: Error) => {
  process.stderr.write(
    `pharn-node-diagnostics sandbox: uncaught exception: ${error.stack ?? error.message}\n`,
  );
  process.exit(1);
});

process.on('unhandledRejection', (reason: unknown) => {
  process.stderr.write(
    `pharn-node-diagnostics sandbox: unhandled rejection: ${messageOf(reason)}\n`,
  );
  process.exit(1);
});
