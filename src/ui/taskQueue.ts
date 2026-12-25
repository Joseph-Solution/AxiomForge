// Runs tasks one at a time, in the order given. Used for undo keys (App.tsx): which history a key in a
// note goes to is only known once the move or undo before it is over.

export class TaskQueue {
  private last: Promise<unknown> = Promise.resolve();
  private left = 0;

  /** Whether a task is running or waiting. */
  get busy(): boolean {
    return this.left > 0;
  }

  /** Resolves when `task` has run, however it ended; its errors are its own to report. */
  run(task: () => Promise<unknown>): Promise<void> {
    this.left++;
    const done = this.last.then(task).then(
      () => void this.left--,
      () => void this.left--,
    );
    this.last = done;
    return done as Promise<void>;
  }
}
