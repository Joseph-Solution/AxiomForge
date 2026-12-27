// The window's undo history for graph changes made outside the editor: deletes, restores, new notes,
// imports (T1.10). Pure: steps bring their own undo and redo, and this module only orders them. It
// lives for the session, one per window. See docs/architecture/undo.md.

import { EntityNotFoundError, FolderError, StateChangedError } from '../store/interface';

/** One change the user made, with how to take it back and do it again. */
export interface UndoStep {
  /** What was done, as the toast says it: "Deleted “Alpha”". */
  label: string;
  /** The same as a noun, for a refusal: "the delete of “Alpha”". */
  what: string;
  /** The entities it names: when one is deleted for good, the step is forgotten. */
  ids: readonly string[];
  undo(): Promise<void>;
  /**
   * The notes whose text it changes (blocks moved, a link swapped or removed), known once it is done: while it
   * is the newest change in one of them, Ctrl+Z there undoes it too (docs/architecture/undo.md#moved-blocks).
   */
  readonly inNotes?: readonly string[];
  /** Left out: the step can be undone once, and not redone. */
  redo?(): Promise<void>;
}

/**
 * How a component records a change it has just started: its step, and its own write (a Ctrl+Z
 * pressed meanwhile waits for it; if it fails, nothing is recorded). With `toast`, the toast says
 * what was done and offers Undo once the write lands.
 */
export type RecordUndo = (step: UndoStep, done: Promise<unknown>, options?: { toast?: boolean }) => void;

export type UndoOutcome =
  | { kind: 'empty' }
  | { kind: 'done'; step: UndoStep }
  /** What the step changed has changed since (another window, the Trash): the step is dropped. */
  | { kind: 'refused'; step: UndoStep; error: unknown }
  /** The write failed (the store is unavailable): the step stays, to be tried again. */
  | { kind: 'failed'; step: UndoStep; error: unknown };

interface Entry {
  step: UndoStep;
  /** Whether the change itself was written: a step is undone only after it is. */
  done: Promise<boolean>;
}

export interface UndoHistoryOptions {
  /** The most steps kept; the oldest go first. */
  limit?: number;
  /** Called after every change to what can be undone or redone. */
  onChange?: () => void;
}

/** The store refusing a step: it no longer fits what is stored. Anything else is a failure. */
/** A folder move that would now be inside itself (T1.16) is a change made meanwhile too. */
export const isRefusal = (error: unknown) => error instanceof StateChangedError || error instanceof EntityNotFoundError || error instanceof FolderError;

export class UndoHistory {
  private undoable: Entry[] = [];
  private redoable: Entry[] = [];
  /** Counts recorded steps: a new step while an undo runs means that undo can't be redone. */
  private generation = 0;
  /** Counts what a key pressed before it can't have meant: a new step, one that didn't go through, steps gone. */
  private surprises = 0;
  /** That count when a key was last pressed, not repeated. */
  private held = 0;
  /** Undo and redo run one at a time, in the order asked (a held Ctrl+Z). */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly limit: number;
  private readonly onChange: () => void;

  constructor({ limit = 100, onChange = () => {} }: UndoHistoryOptions = {}) {
    this.limit = limit;
    this.onChange = onChange;
  }

  /**
   * A step the user just took. `done` is its write: record before awaiting it, so a Ctrl+Z pressed
   * while it runs waits for it. If it fails, the step goes away and what could be redone stays;
   * once it lands, what could be redone is cleared.
   */
  record(step: UndoStep, done?: Promise<unknown>): void {
    const entry: Entry = { step, done: done ? done.then(() => true, () => false) : Promise.resolve(true) };
    this.undoable.push(entry);
    if (this.undoable.length > this.limit) this.undoable.splice(0, this.undoable.length - this.limit);
    this.surprises++;
    const clearRedo = () => { const had = this.redoable.length > 0; this.redoable = []; this.generation++; return had; };
    if (!done) clearRedo();
    this.onChange();
    if (!done) return;
    void entry.done.then((ok) => {
      if (ok) { if (this.undoable.includes(entry) && clearRedo()) this.onChange(); return; }
      this.surprises++;
      if (remove(this.undoable, entry)) this.onChange();
    });
  }

  /**
   * Call as a key is pressed or a button clicked, before anything is awaited: undo() and redo() given the
   * result do nothing once something unexpected has happened since. `repeat` is a key event's (left out for a
   * button): a held key's repeats stand for its first press, so call it for every key, whoever takes it.
   */
  press(repeat?: boolean): number {
    if (repeat) return this.held;
    if (repeat === false) this.held = this.surprises;
    return this.surprises;
  }

  surprisedSince(pressed: number): boolean {
    return pressed !== this.surprises;
  }

  /** Something unexpected, also from outside: what a key must have saved first failed. */
  surprise(): void {
    this.surprises++;
  }

  /** `only`: nothing, unless that step is the next one (a toast's button). */
  undo(pressed = this.surprises, only?: UndoStep): Promise<UndoOutcome> {
    return this.enqueue(() => this.apply('undo', pressed, only));
  }

  redo(pressed = this.surprises, only?: UndoStep): Promise<UndoOutcome> {
    return this.enqueue(() => this.apply('redo', pressed, only));
  }

  /** The step Ctrl+Z would undo now (the toast offers Undo only for it). */
  nextUndo(): UndoStep | null {
    return this.undoable.at(-1)?.step ?? null;
  }

  nextRedo(): UndoStep | null {
    return this.redoable.at(-1)?.step ?? null;
  }

  /** These entities were deleted for good: forget every step that names one. */
  forget(ids: Iterable<string>): void {
    const gone = new Set(ids);
    const keep = (entry: Entry) => !entry.step.ids.some((id) => gone.has(id));
    const before = this.undoable.length + this.redoable.length;
    this.undoable = this.undoable.filter(keep);
    this.redoable = this.redoable.filter(keep);
    if (this.undoable.length + this.redoable.length === before) return;
    this.surprises++;
    this.onChange();
  }

  /** Everything was replaced (a backup restored): nothing before it can be undone. */
  clear(): void {
    this.undoable = [];
    this.redoable = [];
    this.generation++;
    this.surprises++;
    this.onChange();
  }

  private enqueue(run: () => Promise<UndoOutcome>): Promise<UndoOutcome> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async apply(direction: 'undo' | 'redo', pressed: number, only?: UndoStep): Promise<UndoOutcome> {
    if (direction === 'redo') await this.undoable.at(-1)?.done;
    const entry = (direction === 'undo' ? this.undoable : this.redoable).at(-1);
    if (!entry || (only && entry.step !== only)) return { kind: 'empty' };
    const written = await entry.done;
    // Nothing is done in place of what was meant. Nothing unexpected also means `entry` is still the next one.
    if (!written || this.surprisedSince(pressed)) return { kind: 'empty' };
    const generation = this.generation;
    try {
      await (direction === 'undo' ? entry.step.undo() : entry.step.redo!());
    } catch (error) {
      this.surprises++;
      if (!isRefusal(error)) return { kind: 'failed', step: entry.step, error };
      remove(this.undoable, entry);
      remove(this.redoable, entry);
      this.onChange();
      return { kind: 'refused', step: entry.step, error };
    }
    remove(direction === 'undo' ? this.undoable : this.redoable, entry);
    if (direction === 'redo') this.undoable.push(entry);
    // A step recorded meanwhile cleared what could be redone; this undo goes with it.
    else if (entry.step.redo && generation === this.generation) this.redoable.push(entry);
    this.onChange();
    return { kind: 'done', step: entry.step };
  }
}

function remove(entries: Entry[], entry: Entry): boolean {
  const i = entries.indexOf(entry);
  if (i === -1) return false;
  entries.splice(i, 1);
  return true;
}
