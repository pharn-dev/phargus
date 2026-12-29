/** One `[pharn-node-diagnostics]` line on stderr, from either thread; stdout belongs to the app. Never throws. */
export function report(message: string): void {
  try {
    process.stderr.write(`[pharn-node-diagnostics] ${message.replace(/\s+/g, ' ').trim()}\n`);
  } catch {
    // Reporting must never throw into the app; stderr is the only channel.
  }
}

/** The message of a failure inside Pharn Node Diagnostics. Never called with an error of the app. */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
