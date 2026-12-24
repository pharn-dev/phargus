/** One `[phargus]` line on stderr, from either thread; stdout belongs to the app. Never throws. */
export function report(message: string): void {
  try {
    process.stderr.write(`[phargus] ${message.replace(/\s+/g, ' ').trim()}\n`);
  } catch {
    // Reporting must never throw into the app; stderr is the only channel.
  }
}

/** The message of a failure inside Phargus. Never called with an error of the app. */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
