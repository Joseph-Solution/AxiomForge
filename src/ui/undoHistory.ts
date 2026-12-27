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

/** An undo or redo as it was asked for: of the step that was next then, and of no other. */
interface Request {
  direction: 'undo' | 'redo';
  entry: Entry | undefined;
  generation: number;
  stops: number;
}

export interface Asked {
  /** The step asked for, if there is one. */
  step: UndoStep | undefined;
  /** Undoes or redoes that step, if it is still next. `ready` is what must succeed first. */
  run(ready?: () => Promise<boolean>): Promise<UndoOutcome>;
  /** Whether that step's own change was written. */
  written(): Promise<boolean>;
  /** Not this history's after all (a note's own key): false if it is dropped, as one asked before it didn't go through. */
  leave(): boolean;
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
  /** Undo and redo run one at a time, in the order asked (a held Ctrl+Z). */
  private queue: Promise<unknown> = Promise.resolve();
  /** What was asked and hasn't run yet. */
  private readonly asked: Request[] = [];
  /** Counts the undos and redos that didn't go through. */
  private stops = 0;
  private readonly limit: number;
  private readonly onChange: () => void;

  constructor({ limit = 100, onChange = () => {} }: UndoHistoryOptions = {}) {
    this.limit = limit;
    this.onChange = onChange;
  }

  /**
   * A step the user just took. `done` is its write: record before awaiting it, so a Ctrl+Z pressed
   * while it runs waits for it. If it fails, the step goes away. Clears what could be redone.
   */
  record(step: UndoStep, done: Promise<unknown> = Promise.resolve()): void {
    const entry: Entry = { step, done: done.then(() => true, () => false) };
    this.undoable.push(entry);
    if (this.undoable.length > this.limit) this.undoable.splice(0, this.undoable.length - this.limit);
    this.redoable = [];
    this.generation++;
    this.onChange();
    void entry.done.then((ok) => {
      if (!ok && remove(this.undoable, entry)) this.onChange();
    });
  }

  undo(): Promise<UndoOutcome> {
    return this.ask('undo').run();
  }

  redo(): Promise<UndoOutcome> {
    return this.ask('redo').run();
  }

  /**
   * Call as the key is pressed, before anything is awaited: it is bound to the step next then, counting
   * what was asked already. A step recorded after it, or an earlier one that didn't go through, drops it.
   * `only`: nothing, unless that step is next (a toast's button).
   */
  ask(direction: 'undo' | 'redo', only?: UndoStep): Asked {
    const next = this.planned(direction);
    const entry = only && next?.step !== only ? undefined : next;
    const request: Request = { direction, entry, generation: this.generation, stops: this.stops };
    this.asked.push(request);
    const forget = () => {
      const i = this.asked.indexOf(request);
      if (i !== -1) this.asked.splice(i, 1);
    };
    return {
      step: entry?.step,
      run: (ready) => this.enqueue(() => this.apply(request, ready).finally(forget)),
      written: () => entry?.done ?? Promise.resolve(true),
      leave: () => {
        forget();
        return request.stops === this.stops;
      },
    };
  }

  private live(request: Request): boolean {
    return request.generation === this.generation && request.stops === this.stops;
  }

  /** The entry next in `direction` once everything asked and not yet run has gone through. */
  private planned(direction: 'undo' | 'redo'): Entry | undefined {
    const stacks = { undo: [...this.undoable], redo: [...this.redoable] };
    for (const request of this.asked) {
      const { entry } = request;
      if (!this.live(request) || !entry || !remove(stacks[request.direction], entry)) continue;
      if (request.direction === 'redo' || entry.step.redo) stacks[request.direction === 'undo' ? 'redo' : 'undo'].push(entry);
    }
    return stacks[direction].at(-1);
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
    if (this.undoable.length + this.redoable.length !== before) this.onChange();
  }

  /** Everything was replaced (a backup restored): nothing before it can be undone. */
  clear(): void {
    this.undoable = [];
    this.redoable = [];
    this.generation++;
    this.onChange();
  }

  private enqueue(run: () => Promise<UndoOutcome>): Promise<UndoOutcome> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async apply(request: Request, ready?: () => Promise<boolean>): Promise<UndoOutcome> {
    const { direction, entry } = request;
    if (!entry || !this.live(request)) return { kind: 'empty' };
    const written = (!ready || (await ready())) && (await entry.done);
    if (!this.live(request)) return { kind: 'empty' };
    // What it waited for failed, or its step is no longer next: no other is taken in its place.
    if (!written || (direction === 'undo' ? this.undoable : this.redoable).at(-1) !== entry) {
      this.stops++;
      return { kind: 'empty' };
    }
    const generation = this.generation;
    try {
      await (direction === 'undo' ? entry.step.undo() : entry.step.redo!());
    } catch (error) {
      this.stops++;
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
