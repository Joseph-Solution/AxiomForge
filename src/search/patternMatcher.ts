// Runs patterns in a worker, one at a time, and stops one that takes too long or is no longer wanted.

import type { PatternReply, PatternRequest } from './pattern';

export const PATTERN_TIMEOUT_MS = 2000;

/** What the matcher needs of a Worker. */
export interface PatternWorker {
  postMessage(request: PatternRequest): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<PatternReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

/** Why there is no answer: it took too long, or `cancel` was called. */
export class PatternStopped extends Error {
  readonly cancelled: boolean;
  constructor(cancelled: boolean) {
    super(cancelled ? 'The pattern search was cancelled.' : 'The pattern took too long.');
    this.cancelled = cancelled;
  }
}

const startWorker = (): PatternWorker => new Worker(new URL('./patternWorker.ts', import.meta.url), { type: 'module' });

export class PatternMatcher {
  private readonly start: () => PatternWorker;
  private readonly timeoutMs: number;
  /** Kept for the next pattern; a stopped one is gone. */
  private worker: PatternWorker | null = null;
  private stop: ((error: Error) => void) | null = null;

  constructor(start: () => PatternWorker = startWorker, timeoutMs = PATTERN_TIMEOUT_MS) {
    this.start = start;
    this.timeoutMs = timeoutMs;
  }

  /** The ids of the rows with a match. A pattern still running is cancelled. */
  match(request: PatternRequest): Promise<string[]> {
    this.cancel();
    const worker = (this.worker ??= this.start());
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const settle = () => {
        if (timer) clearTimeout(timer);
        this.stop = worker.onmessage = worker.onerror = null;
      };
      const stop = (this.stop = (error: Error) => {
        settle();
        worker.terminate();
        if (this.worker === worker) this.worker = null;
        reject(error);
      });
      worker.onmessage = ({ data }) => {
        if ('started' in data) {
          // From here, not from the request: handing over the texts of a large graph takes a while too.
          timer = setTimeout(() => stop(new PatternStopped(false)), this.timeoutMs);
          return;
        }
        settle();
        if ('ids' in data) resolve(data.ids);
        else reject(new Error(data.error));
      };
      worker.onerror = (event) => stop(new Error(event.message || 'The pattern search could not start.'));
      worker.postMessage(request);
    });
  }

  cancel(): void {
    this.stop?.(new PatternStopped(true));
  }
}
