// The editors on screen (the note, and a relation's notes in the Inspector), for what changes a stored
// body behind them: a block moved to another note, or that move undone. Each editor reads its body once,
// so without this its next save would come from a body no longer stored, and make a conflict copy.
// See docs/architecture/editor.md#moving-a-block-to-another-note.

import type { IGraphStore } from '../store/interface';
import { TaskQueue } from '../ui/taskQueue';
import type { UndoStep } from '../ui/undoHistory';

export interface OpenEditor {
  entityId: string;
  /** The editor's own element. */
  element: HTMLElement;
  /** Takes no keys until the returned function is called, which gives back the focus it had. */
  pause(): () => void;
  /** It is paused, and had the focus. */
  readonly heldFocus: boolean;
  /** Saves what was typed. */
  flush(): Promise<void>;
  /** Shows this stored body, keeping the typing's undo history; nothing if it already does. True if the note holds other blocks now. */
  show(stored: string): boolean;
  /** Empties the undo and redo history, when what it holds would be wrong (docs/architecture/undo.md#moved-blocks). */
  startOver(): void;
  /** See NoteTimeline. */
  mark(step: UndoStep): void;
  isNext(step: UndoStep | null, command: 'undo' | 'redo'): boolean;
  /** The editor's own undo or redo. */
  run(command: 'undo' | 'redo'): void;
}

const open = new Set<OpenEditor>();

/** Returns a function that removes it. */
export function registerEditor(editor: OpenEditor): () => void {
  open.add(editor);
  return () => void open.delete(editor);
}

export const openEditors = (): OpenEditor[] => [...open];

/** Every open editor starts an empty undo history, also one whose body did not change: its history can hold a link to a block that moved. */
export const startAllOver = (): void => openEditors().forEach((editor) => editor.startOver());

/**
 * Runs `change`, a write that changes stored bodies, with every open editor saved and taking no keys;
 * then each shows its body as stored now. Nothing runs if a save fails. One change at a time.
 * Every open editor starts an empty undo history if the change asks for it with `startOver` (it moves blocks between
 * notes, or changes a link's target), or if a body shown holds other blocks than before: another window's, taken in with it.
 */
export function changeBodies(store: Pick<IGraphStore, 'getEntity'>, change: () => Promise<void>, { startOver = false } = {}): Promise<void> {
  return new Promise((resolve, reject) => void changes.run(() => changeNow(store, change, startOver).then(resolve, reject)));
}

const changes = new TaskQueue();

async function changeNow(store: Pick<IGraphStore, 'getEntity'>, change: () => Promise<void>, startOver: boolean): Promise<void> {
  const resume = openEditors().map((editor) => editor.pause());
  try {
    await Promise.all(openEditors().map((editor) => editor.flush()));
    await change();
    // Also one opened meanwhile, which may have read the body from before.
    let stale = startOver;
    await Promise.all(
      openEditors().map(async (editor) => {
        try {
          const entity = await store.getEntity(editor.entityId);
          if (entity && editor.show(entity.content)) stale = true;
        } catch (error) {
          // The change is done. This editor's next save finds the body changed, and keeps both versions.
          console.error('[AxiomForge] could not show a changed body', error);
        }
      }),
    );
    if (stale) startAllOver();
  } finally {
    resume.forEach((again) => again());
  }
}

/**
 * The editor a key was typed in: the one that has the focus, or lost it because it is paused (the page
 * has it then). Null for a key typed anywhere else.
 */
export function editorOfKey(target: HTMLElement | null, editors: readonly OpenEditor[] = openEditors()): OpenEditor | null {
  return (
    editors.find((editor) => target?.isContentEditable && editor.element.contains(target)) ??
    editors.find((editor) => editor.heldFocus && (!target || target === target.ownerDocument.body || editor.element.contains(target))) ??
    null
  );
}
