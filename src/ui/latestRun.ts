// One run at a time, for work that is asked for more often than it can finish (the list's search: a
// keystroke each). No React: unit-tested in tests/latestRun.test.ts.

export type Run = (isLatest: () => boolean) => Promise<void>;

/**
 * A function that never runs two at once. A call while one is running waits for it, then runs once
 * for every call made meanwhile (the newest one's `run`), so it reads what is newest then. Each call
 * settles with a run that started after it was made. `isLatest()` turns false as soon as a newer run
 * is asked for: what this one found is then out of date, and is better dropped.
 */
export function latestRun(): (run: Run) => Promise<void> {
  let running: Promise<void> | null = null;
  let waiting: { run: Run; done: Promise<void> } | null = null;

  const start = (run: Run): Promise<void> => {
    const current = run(() => waiting === null);
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    running = settled;
    void settled.then(() => {
      if (running === settled) running = null;
    });
    return current;
  };

  return (run) => {
    if (!running) return start(run);
    if (waiting) {
      waiting.run = run;
      return waiting.done;
    }
    const next: { run: Run; done: Promise<void> } = {
      run,
      done: running.then(() => {
        waiting = null;
        return start(next.run);
      }),
    };
    waiting = next;
    return next.done;
  };
}
