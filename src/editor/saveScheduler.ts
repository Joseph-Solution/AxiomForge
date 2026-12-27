// Debounced, serialized saves: at most one save runs and at most one waits behind it. Edits made
// during a save replace the waiting value, so however slow a save is, only the newest value follows
// it. The snapshot is taken synchronously when a save is triggered (so a flush on unmount still
// captures the editor state before it is destroyed).
//
// A failed save is never dropped: its snapshot is kept and retried by the next flush (or replaced
// by a newer snapshot after further edits), and flush() rejects while it is still unsaved. A
// snapshot that can't be taken keeps the edits dirty, and flush() rejects until one can. Every
// scheduler with unsaved work is listed for flushPendingSaves(), even after its editor unmounted.
//
// When the page or window is going away, stagePendingSaves() first hands every unsaved value to
// the store's stageEdit (synchronous, survives the page), so the next start saves whatever the
// final flush can't finish. See docs/architecture/editor.md (Save pipeline).

import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

export const SAVE_DEBOUNCE_MS = 300;

interface Save<T> {
  /** Replaced by newer snapshots until the save starts. */
  value: T;
  /** Settles when the save has finished; `failure` is null if it committed. Never rejects. */
  done: Promise<{ failure: { error: unknown } | null }>;
}

export class SaveScheduler<T> {
  private readonly snapshot: () => T;
  private readonly task: (value: T) => Promise<void>;
  private readonly delayMs: number;
  private readonly onError: (error: unknown) => void;
  private readonly stageValue: ((value: T) => void) | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Edits since the last snapshot. */
  private dirty = false;
  private running: Save<T> | null = null;
  /** The one save that starts when the running one finishes (at once if there is none). */
  private waiting: Save<T> | null = null;
  /** The value of a save that failed, while nothing newer replaces it. */
  private failed: { value: T } | null = null;

  constructor(options: {
    snapshot: () => T;
    task: (value: T) => Promise<void>;
    delayMs?: number;
    onError?: (error: unknown) => void;
    /** Stage a value that may not finish saving (IGraphStore.stageEdit). Synchronous; may throw. */
    stage?: (value: T) => void;
  }) {
    this.snapshot = options.snapshot;
    this.task = options.task;
    this.delayMs = options.delayMs ?? SAVE_DEBOUNCE_MS;
    this.onError = options.onError ?? ((error) => console.error('[AxiomForge] save failed', error));
    this.stageValue = options.stage ?? null;
  }

  /**
   * Stage the newest unsaved value: the pending edits if any, else the save waiting, running or failed.
   * Returns false if there is an unsaved value but no `stage` option to keep it. Throws if staging
   * fails (e.g. storage full, or no durable storage).
   */
  stageUnsaved(): boolean {
    if (!unsaved.has(this as SaveScheduler<unknown>)) return true;
    const value = this.dirty ? { value: this.snapshot() } : (this.waiting ?? this.running ?? this.failed);
    if (!value) return true;
    if (!this.stageValue) return false;
    this.stageValue(value.value);
    return true;
  }

  /** Edits not yet saved: scheduled, or a save that failed. */
  get pending(): boolean {
    return this.dirty || this.failed !== null;
  }

  /** Pending, or in a save that waits or runs: not all of it is known to be stored. */
  get busy(): boolean {
    return this.pending || this.waiting !== null || this.running !== null;
  }

  /** Mark dirty and (re)start the debounce timer. */
  schedule(): void {
    this.dirty = true;
    unsaved.add(this as SaveScheduler<unknown>);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.save();
      } catch (error) {
        this.onError(error); // the snapshot failed: the edits stay dirty for the next flush
      }
    }, this.delayMs);
  }

  /**
   * Save now if dirty (or retry a failed save). Resolves once the edits made before this call, or
   * newer ones, are committed; edits typed after their save started aren't waited for. Rejects if
   * that save fails or the snapshot can't be taken.
   */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    let save: Save<T> | null;
    try {
      save = this.save();
    } catch (error) {
      this.onError(error);
      await (this.waiting ?? this.running)?.done; // let the older edits land first
      throw error;
    }
    const failure = (await save?.done)?.failure;
    if (failure) throw failure.error;
  }

  /**
   * The save that commits everything edited so far, queued if needed; null if all is saved. Throws
   * if the snapshot can't be taken: the edits then stay dirty (and listed), so every flush rejects
   * until one can (docs/architecture/editor.md#save-pipeline).
   */
  private save(): Save<T> | null {
    if (this.dirty) {
      const value = this.snapshot();
      this.dirty = false;
      return this.enqueue(value);
    }
    if (this.failed) return this.enqueue(this.failed.value);
    return this.waiting ?? this.running;
  }

  private enqueue(value: T): Save<T> {
    this.failed = null; // retried, or replaced by a newer value
    if (this.waiting) {
      // Not started yet: the newer value goes in its place, and whoever awaits it gets the newer one.
      this.waiting.value = value;
      return this.waiting;
    }
    const previous: Promise<unknown> = this.running?.done ?? Promise.resolve();
    const save: Save<T> = { value, done: previous.then(() => this.start(save)) };
    this.waiting = save;
    return save;
  }

  private async start(save: Save<T>): Promise<{ failure: { error: unknown } | null }> {
    this.waiting = null;
    this.running = save;
    let failure: { error: unknown } | null = null;
    try {
      await this.task(save.value);
    } catch (error) {
      failure = { error };
    }
    this.running = null;
    // Keep a failed value for retry, unless newer edits replace it.
    if (failure && !this.waiting && !this.dirty) this.failed = { value: save.value };
    // Still listed while anything is unsaved, so flushPendingSaves() keeps waiting for it.
    if (!this.busy) unsaved.delete(this as SaveScheduler<unknown>);
    if (failure) {
      try {
        this.onError(failure.error);
      } catch (error) {
        console.error('[AxiomForge] reporting a failed save failed', error); // the next save must still run
      }
    }
    return { failure };
  }
}

/** Schedulers with unsaved edits (scheduled, in flight, or failed), mounted or not. */
const unsaved = new Set<SaveScheduler<unknown>>();

/**
 * Save every pending edit now, e.g. before a view change mounts another editor for the same
 * entity (editors read their content once, on mount). Rejects if any save still fails; each
 * failure has already been reported through its scheduler's onError.
 */
export async function flushPendingSaves(): Promise<void> {
  const results = await Promise.allSettled([...unsaved].map((scheduler) => scheduler.flush()));
  const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failure) throw failure.reason;
}

/**
 * Stage every unsaved edit with the store (stageEdit), synchronously, so the next start saves what
 * a refresh or close cuts off. Returns false if any edit couldn't be staged (e.g. storage full).
 */
export function stagePendingSaves(): boolean {
  let allStaged = true;
  for (const scheduler of unsaved) {
    try {
      if (!scheduler.stageUnsaved()) allStaged = false;
    } catch (error) {
      allStaged = false;
      console.error('[AxiomForge] could not stage an unsaved edit', error);
    }
  }
  return allStaged;
}

/** Edits made while closing keep the close waiting for at most this many more rounds of saves. */
const MAX_CLOSE_ROUNDS = 5;

/**
 * Before the window closes: stage and save every unsaved edit, again for edits made meanwhile,
 * until nothing is unsaved. Resolves true when it is safe to close: everything saved, or whatever
 * is still unsaved (a failed save, or edits that kept coming) is durably staged at the end.
 */
export async function settleBeforeClose(): Promise<boolean> {
  for (let round = 0; round < MAX_CLOSE_ROUNDS && unsaved.size > 0; round++) {
    stagePendingSaves(); // an early copy, in case the window goes away mid-save
    try {
      await flushPendingSaves();
    } catch {
      break; // a save failed (already reported): only staging can keep it now
    }
  }
  // Synchronous, right before the window goes: the newest value of anything still unsaved.
  return unsaved.size === 0 || stagePendingSaves();
}

/**
 * Desktop app (Tauri): closing the window first settles every unsaved edit (settleBeforeClose),
 * including edits made while it waits. If an edit could be neither saved nor durably staged, the
 * window stays open once and `onError` explains; closing it again closes it anyway. `alsoBeforeClose`
 * runs first (view settings), and `afterEditors` runs after editors settle (queued graph writes); neither keeps the window open. In a plain browser this does nothing. Returns a function that removes the listener.
 */
export function flushSavesOnWindowClose(onError: (error: unknown) => void = console.error, alsoBeforeClose?: () => Promise<void>, afterEditors?: () => Promise<void>): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;
  let warned = false;
  void getCurrentWindow()
    .onCloseRequested(async (event) => {
      // One listener does it all: Tauri closes the window as soon as any listener's handler ends.
      await alsoBeforeClose?.().catch(() => {});
      const safe = await settleBeforeClose();
      await afterEditors?.().catch(() => {});
      if (safe || warned) return;
      warned = true;
      event.preventDefault();
      onError(new Error('Some edits could not be saved or kept for the next start. Close again to quit anyway.'));
    })
    .then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/**
 * When the page is about to go away (refresh, close, hidden tab), stage every unsaved edit, then
 * start saving it (docs/architecture/editor.md, Save pipeline). A save takes several round trips
 * and a fast reload can cut it off; the staged copy is saved by the next start instead.
 * `beforeunload` comes earliest; `pagehide` and a hidden tab cover the cases where it doesn't fire.
 * Returns a function that removes the listeners.
 */
export function flushSavesOnPageExit(target: Window = window): () => void {
  const flush = () => {
    stagePendingSaves();
    // Failures were already reported through each scheduler's onError.
    void flushPendingSaves().catch(() => {});
  };
  const onVisibility = () => target.document.visibilityState === 'hidden' && flush();
  target.addEventListener('beforeunload', flush);
  target.addEventListener('pagehide', flush);
  target.document.addEventListener('visibilitychange', onVisibility);
  return () => {
    target.removeEventListener('beforeunload', flush);
    target.removeEventListener('pagehide', flush);
    target.document.removeEventListener('visibilitychange', onVisibility);
  };
}
