import { EventEmitter } from 'node:events';
import type { WorkerOptions } from 'node:worker_threads';
import { SENT, type ToWorker, type WorkerInput } from '../protocol.js';

/** A stand-in for `Worker` that records what it is sent and answers only when a test tells it to. */
export class FakeWorker extends EventEmitter {
  static created: FakeWorker[] = [];
  readonly posted: ToWorker[] = [];
  readonly file: string;
  readonly options: WorkerOptions;
  refed = true;
  terminated = false;

  constructor(file: string, options: WorkerOptions) {
    super();
    this.file = file;
    this.options = options;
    FakeWorker.created.push(this);
  }

  /** The error lines posted so far, across every batch. */
  get lines(): string[] {
    return this.posted.flatMap((message) =>
      'lines' in message ? message.lines.split('\n').filter((line) => line !== '') : [],
    );
  }

  get ended(): boolean {
    return this.posted.some((message) => 'end' in message);
  }

  postMessage(message: ToWorker): void {
    this.posted.push(message);
  }

  ref(): void {
    this.refed = true;
  }

  unref(): void {
    this.refed = false;
  }

  terminate(): Promise<number> {
    this.terminated = true;
    queueMicrotask(() => this.emit('exit', 1));
    return Promise.resolve(1);
  }

  /** Ends as the real worker does once it has sent everything. */
  finish(outcome: number = SENT): void {
    Atomics.store((this.options.workerData as WorkerInput).done, 0, outcome);
    this.emit('exit', 0);
  }
}
