// App-level undo/redo history for graph changes outside the editor (docs/architecture/undo.md),
// block-move sequencing, and the global capture-phase Ctrl+Z / Ctrl+Shift+Z shortcut.

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { getDisplayName } from '../core/tiptap';
import { changeBodies, editorOfKey, openEditors, type OpenEditor } from '../editor/openEditors';
import { graphStore } from '../store';
import { blockMoveStep, type BlockMove, type MovedBlocks } from '../ui/blockMoveSteps';
import { cancelDrag } from '../ui/cancelDrag';
import { UserNotice } from '../ui/notice';
import { TaskQueue } from '../ui/taskQueue';
import { UndoHistory, type RecordUndo, type UndoStep } from '../ui/undoHistory';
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
    async (direction: 'undo' | 'redo') => {
      // A pending save of a note this deletes would bring it back: save first, or stay put.
      if (!(await pendingSaved())) return;
      const outcome = await history[direction]();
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
    [clearSelected, history, pendingSaved, refresh, reportError, selectedIdRef, showToast],
  );

  /** step, after any move or undo of one still running. */
  const stepInOrder = useCallback(
    (direction: 'undo' | 'redo') => {
      const next = direction === 'undo' ? history.nextUndo() : history.nextRedo();
      void (next?.inNotes || inOrder.busy ? inOrder.run(() => step(direction)) : step(direction));
    },
    [history, inOrder, step],
  );

  /** The undo key held now called a drag off: its repeats undo nothing either. */
  const spentOnDrag = useRef(false);

  useEffect(() => {
    const inNote = async (editor: OpenEditor, command: 'undo' | 'redo') => {
      if (editor.isNext(command === 'undo' ? history.nextUndo() : history.nextRedo(), command)) await step(command);
      else editor.run(command);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // A drag is called off first, and that press does nothing else (docs/architecture/undo.md).
      if (undoCommand(pick(event))) {
        if (cancelDrag()) spentOnDrag.current = true;
        else if (!event.repeat) spentOnDrag.current = false;
        if (spentOnDrag.current) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
      const element = event.target instanceof HTMLElement ? event.target : null;
      const editor = event.isComposing ? null : editorOfKey(element);
      const noteCommand = editor && undoCommand(pick(event));
      if (editor && noteCommand) {
        // The editor's own, unless a move is the newest change here (docs/architecture/undo.md#moved-blocks).
        const next = noteCommand === 'undo' ? history.nextUndo() : history.nextRedo();
        if (!inOrder.busy && !editor.heldFocus && !editor.isNext(next, noteCommand)) return;
        event.preventDefault();
        event.stopPropagation();
        void inOrder.run(() => inNote(editor, noteCommand));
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
