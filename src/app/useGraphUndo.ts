// App-level undo/redo history for graph changes outside the editor (docs/architecture/undo.md),
// block-move sequencing, and the global capture-phase Ctrl+Z / Ctrl+Shift+Z shortcut.

import { useCallback, useEffect, useState, type RefObject } from 'react';
import { getDisplayName } from '../core/tiptap';
import { changeBodies, editorOfKey, openEditors, type OpenEditor } from '../editor/openEditors';
import { graphStore } from '../store';
import { blockMoveStep, type BlockMove, type MovedBlocks } from '../ui/blockMoveSteps';
import { UserNotice } from '../ui/notice';
import { TaskQueue } from '../ui/taskQueue';
import { UndoHistory, type Asked, type RecordUndo, type UndoStep } from '../ui/undoHistory';
import { graphUndoKey, undoCommand } from '../ui/undoKeys';
import type { Toast } from './useNotifications';

/** The key and modifiers of a key event (its target is read apart: it must be an element). */
const pick = ({ key, code, ctrlKey, metaKey, altKey, shiftKey, isComposing }: KeyboardEvent) => ({
  key,
  code,
  ctrlKey,
  metaKey,
  altKey,
  shiftKey,
  isComposing,
});

/** A step that changed notes was just made, undone or redone: in those notes, Ctrl+Z or Ctrl+Shift+Z takes it next. */
const markNewest = (step: UndoStep) => {
  for (const editor of openEditors()) if (step.inNotes?.includes(editor.entityId)) editor.mark(step);
};

/** Whether a key in this note may mean `step`. A swap or removal names no note until it is written. */
const mayChange = (step: UndoStep | undefined, { entityId }: OpenEditor) => !!step?.inNotes && (!step.inNotes.length || step.inNotes.includes(entityId));

/** A Ctrl+Z or Ctrl+Shift+Z pressed in a note: returns what to do when its turn comes, the graph's undo, the editor's own, or nothing. */
export function noteKey(history: UndoHistory, editor: OpenEditor, command: 'undo' | 'redo', graph: (asked: Asked) => Promise<void>): () => Promise<void> {
  const asked = history.ask(command);
  if (!mayChange(asked.step, editor)) asked.leave(); // the key takes no step of the graph's
  return async () => {
    // Asked for a change in this note that was never written: dropped, not turned on the typing.
    const lost = mayChange(asked.step, editor) && !(await asked.written());
    if (lost || editor.isNext(asked.step ?? null, command)) await graph(asked);
    else if (asked.leave()) editor.run(command);
  };
}

interface GraphUndoOptions {
  pendingSaved: () => Promise<boolean>;
  selectedIdRef: RefObject<string | null>;
  clearSelected: () => void;
  refresh: () => Promise<void>;
  reportError: (error: unknown) => void;
  showToast: (request: Omit<Toast, 'timer'>, seconds?: number) => void;
}

export function useGraphUndo(options: GraphUndoOptions) {
  const { pendingSaved, selectedIdRef, clearSelected, refresh, reportError, showToast } = options;
  /** Graph changes made outside the editor, for Ctrl+Z / Ctrl+Shift+Z (docs/architecture/undo.md). */
  const [, setHistoryChanges] = useState(0);
  const [history] = useState(() => new UndoHistory({ onChange: () => setHistoryChanges((n) => n + 1) }));
  /** Moves, undos and redos, one at a time: which history a key in a note goes to depends on the one before. */
  const [inOrder] = useState(() => new TaskQueue());

  /** A change from the Inspector or the whiteboard: its undo step, and the toast once it lands. */
  const offerUndo = useCallback<RecordUndo>(
    (step, done, { toast = false } = {}) => {
      history.record(step, done);
      if (step.inNotes) void inOrder.run(() => done.then(() => markNewest(step), () => {})); // its component reports a failure
      if (toast) done.then(() => showToast({ message: step.label, step, offer: 'undo' }), () => {});
    },
    [history, inOrder, showToast],
  );

  /** A block goes to the end of another note: its undo step, and where it went, since that note isn't open. */
  const moving = useCallback(
    (move: BlockMove, moved: Promise<MovedBlocks>) => {
      const step = blockMoveStep(graphStore, move, moved, (write) => changeBodies(graphStore, write, { startOver: true }));
      history.record(step, moved);
      void inOrder.run(async () => {
        await moved; // BlockEditor reports a failure
        markNewest(step);
        const to = await graphStore.getEntity(move.toId).catch(() => null);
        if (to) step.name(getDisplayName(to));
        showToast({ message: step.label, step, offer: 'undo' });
      });
    },
    [history, inOrder, showToast],
  );

  /** Ctrl+Z / Ctrl+Shift+Z outside the editor and text fields, or the toast's Undo / Redo. */
  const step = useCallback(
    async (direction: 'undo' | 'redo', asked: Asked) => {
      // A pending save of a note this deletes would bring it back: save first, or drop the key.
      const outcome = await asked.run(pendingSaved);
      if (outcome.kind === 'empty') return;
      if (outcome.kind === 'failed') return reportError(outcome.error);
      if (outcome.kind === 'refused') {
        return reportError(new UserNotice(`Can’t ${direction} ${outcome.step.what}: it has changed since, in another window or in the Trash.`));
      }
      const { step } = outcome;
      markNewest(step);
      showToast({ message: `${direction === 'undo' ? 'Undone' : 'Redone'}: ${step.label}`, step, offer: direction === 'undo' ? 'redo' : 'undo' });
      // The open note may be in the Trash now.
      const id = selectedIdRef.current;
      if (id && step.ids.includes(id) && (await graphStore.getEntity(id))?.deletedAt != null && selectedIdRef.current === id) clearSelected();
      await refresh().catch(reportError);
    },
    [clearSelected, pendingSaved, refresh, reportError, selectedIdRef, showToast],
  );

  /** step, after any move or undo of one still running. `only`: the step a toast's button offers. */
  const stepInOrder = useCallback(
    (direction: 'undo' | 'redo', only?: UndoStep) => {
      const asked = history.ask(direction, only);
      void (asked.step?.inNotes || inOrder.busy ? inOrder.run(() => step(direction, asked)) : step(direction, asked));
    },
    [history, inOrder, step],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const element = event.target instanceof HTMLElement ? event.target : null;
      const editor = event.isComposing ? null : editorOfKey(element);
      const noteCommand = editor && undoCommand(pick(event));
      if (editor && noteCommand) {
        // The editor's own, unless a move is the newest change here (docs/architecture/undo.md#moved-blocks).
        const next = noteCommand === 'undo' ? history.nextUndo() : history.nextRedo();
        if (!inOrder.busy && !editor.heldFocus && !editor.isNext(next, noteCommand)) return;
        event.preventDefault();
        event.stopPropagation();
        void inOrder.run(noteKey(history, editor, noteCommand, (asked) => step(noteCommand, asked)));
        return;
      }
      const target = element && {
        tagName: element.tagName,
        type: (element as HTMLInputElement).type,
        isContentEditable: element.isContentEditable,
        editorOwned: !!element.closest('[data-undo]'),
      };
      const command = graphUndoKey({ ...pick(event), target });
      if (!command) return;
      event.preventDefault();
      stepInOrder(command);
    };
    // Before the editor's own keys, which would undo typing while a move is newer.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [history, inOrder, step, stepInOrder]);

  return { history, offerUndo, moving, stepInOrder };
}
