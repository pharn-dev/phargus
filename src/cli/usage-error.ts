/** A bad command line: reported as `pharn-node-diagnostics: <message>` and exit code 2, never with a stack. */
export class UsageError extends Error {
  readonly exitCode = 2;

  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}
