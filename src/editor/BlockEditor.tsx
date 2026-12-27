// Tiptap body editor for one entity. Saves through IGraphStore.saveContent with a 300ms debounce.
// Mount with `key={entityId}`: switching entities remounts, flushing the previous entity's save.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { getDisplayName, parseContent } from '../core/tiptap';
import { graphStore, type SaveContentResult } from '../store';
import { MoveBlocksError } from '../store/interface';
import type { BlockMove, MovedBlocks } from '../ui/blockMoveSteps';
import type { Node as PmNode } from '@tiptap/pm/model';
import { TextSelection, type Transaction } from '@tiptap/pm/state';
import type { PendingDraft } from '../workspace/pendingDraft';
import { BlockHandle } from './BlockHandle';
import type { MoveTargets } from './BlockMenu';
import { MOVE_BLOCK_EVENT, takeBlocksOut, type MoveBlockRequest } from './blockMove';
import { blocksByIds } from './foldExt';
import { BodyVersions } from './bodyVersions';
import { NoteTimeline } from './noteTimeline';
import { changeBodies, registerEditor, startAllOver } from './openEditors';
import { blockIdPluginKey } from './blockIdExt';
import { revealBlock } from './blockReveal';
import { STORE_SYNC_META, chipRemapTransaction } from './chipSync';
import { CORE_EXTENSIONS } from './clearDocExt';
import { ConflictCopy } from './conflictCopy';
import { FindBar } from './FindBar';
import { LinkMenu } from './LinkMenu';
import { createEditorExtensions } from './extensions';
import { LINK_ERROR_EVENT, OPEN_LINK_EVENT, type OpenLinkDetail } from './relationLinkExt';
import { SaveScheduler } from './saveScheduler';
import { SelectionToolbar } from './SelectionToolbar';
import { blocksDiffer, storedBodyTransaction } from './storedBody';
import { UserNotice } from '../ui/notice';
import { useLatest } from '../ui/useLatest';

/** A body with nothing in it but one empty paragraph. */
function isBlankDoc(doc: PmNode): boolean {
  return doc.childCount === 1 && doc.firstChild!.type.name === 'paragraph' && doc.firstChild!.childCount === 0;
}

interface BlockEditorProps {
  entityId: string;
  /** Content as loaded from the store; read once on mount. */
  initialContent: string;
  /** What to save the body as if the entity was permanently deleted in another tab or window. */
  recreateAs: () => { title?: string };
  placeholder?: string;
  autofocus?: boolean;
  draft?: PendingDraft | null;
  /** Smaller editor without the block handle (used in the Inspector). */
  compact?: boolean;
  onSaved?: (result: SaveContentResult) => void;
  onError?: (error: unknown) => void;
  /** A `[[ ]]` chip was clicked. */
  onOpenLink?: (link: OpenLinkDetail) => void;
  /** Show this block (a block link was opened); a new `nonce` shows it again. */
  reveal?: BlockRevealRequest | null;
  /** A block starts to move to the end of `toId` (Move to…, or dropped on its row in the list); `moved` is its write. */
  onMove?: (move: BlockMove, moved: Promise<MovedBlocks>) => void;
  /** The user edited the body. */
  onEdit?: () => void;
}

export interface BlockRevealRequest {
  blockId: string;
  nonce: number;
}

export const BlockEditor = memo(function BlockEditor({
  entityId,
  initialContent,
  recreateAs,
  placeholder = "Start writing, or type '/' for commands and '[[' to link…",
  autofocus = false,
  draft = null,
  compact = false,
  onSaved,
  onError,
  onOpenLink,
  reveal = null,
  onMove,
  onEdit,
}: BlockEditorProps) {
  const schedulerRef = useRef<SaveScheduler<string> | null>(null);
  /** Moves blocks of this note to the end of another (set up with the save pipeline, below). */
  const moveRef = useRef<((blockIds: readonly string[], toId: string) => Promise<MovedBlocks>) | null>(null);
  const callbacks = useLatest({ onSaved, onError, onOpenLink, recreateAs, onMove, onEdit });
  const [loadedContent] = useState(initialContent); // read once per mount
  const [extensions] = useState(() =>
    createEditorExtensions({ emptyPlaceholder: placeholder, store: graphStore, entityId }),
  );
  const shellRef = useRef<HTMLDivElement>(null);

  // Chip clicks and failed link writes arrive as DOM events from the editor (relationLinkExt.ts).
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const onOpen = (event: Event) => callbacks.current.onOpenLink?.((event as CustomEvent<OpenLinkDetail>).detail);
    const onLinkError = (event: Event) => callbacks.current.onError?.((event as CustomEvent<unknown>).detail);
    shell.addEventListener(OPEN_LINK_EVENT, onOpen);
    shell.addEventListener(LINK_ERROR_EVENT, onLinkError);
    return () => {
      shell.removeEventListener(OPEN_LINK_EVENT, onOpen);
      shell.removeEventListener(LINK_ERROR_EVENT, onLinkError);
    };
  }, [callbacks]);

  const editor = useEditor({
    extensions,
    enableCoreExtensions: CORE_EXTENSIONS,
    content: parseContent(loadedContent) ?? '',
    immediatelyRender: false, // avoids @tiptap/react's 1ms scheduleDestroy() racing with Suspense/lazy mount
    shouldRerenderOnTransaction: false, // typing never re-renders React
    onUpdate: ({ transaction }) => {
      if (transaction.getMeta(STORE_SYNC_META)) return; // mirrors store state; nothing to save
      // Giving a blank body its block id is not an edit: merely viewing an empty note or link
      // (e.g. in the Inspector) must not write it or reorder the list.
      if (transaction.getMeta(blockIdPluginKey) && isBlankDoc(transaction.doc)) return;
      // The user's own change: not ids given on loading, nor what a plugin adds to a blur or selection.
      if (transaction.docChanged && !transaction.getMeta(blockIdPluginKey)) callbacks.current.onEdit?.();
      schedulerRef.current?.schedule();
    },
  });

  // Tiptap's own `autofocus` can fire before the view is attached to the page (e.g. when the
  // pane mounts from an empty state). Child effects run first, so by now <EditorContent> has
  // attached the view; focus synchronously (no rAF: it is throttled in background windows).
  useEffect(() => {
    if (editor && autofocus && !draft && !editor.isDestroyed) editor.commands.focus('end');
  }, [editor, autofocus, draft]);

  // After the autofocus above, so the revealed block keeps the cursor. By now <EditorContent> has
  // attached the view (child effects run first), so the block can be scrolled to.
  const revealNonce = reveal?.nonce;
  const revealId = reveal?.blockId;
  useEffect(() => {
    if (!editor || !revealId || editor.isDestroyed) return;
    if (!revealBlock(editor, revealId)) {
      callbacks.current.onError?.(new UserNotice('The linked block is no longer in this note.'));
    }
  }, [editor, revealId, revealNonce, callbacks]);

  /** Move blocks to another note, reported through onMove, and onError if it fails. One at a time. */
  const movingRef = useRef(false);
  const moveBlock = useCallback(
    async (blockIds: readonly string[], toId: string) => {
      const move = moveRef.current;
      if (!move || movingRef.current) return;
      movingRef.current = true;
      const moved = move(blockIds, toId);
      callbacks.current.onMove?.({ fromId: entityId, toId }, moved);
      try {
        await moved;
      } catch (error) {
        callbacks.current.onError?.(error);
      } finally {
        movingRef.current = false;
      }
    },
    [callbacks, entityId],
  );

  const moveTargets = useMemo<MoveTargets>(
    () => ({ noteId: entityId, find: (search) => graphStore.listSummaries({ search, skipBareLinks: true }), move: moveBlock }),
    [entityId, moveBlock],
  );

  // Blocks of this note dropped on another note's row in the list (App.tsx).
  useEffect(() => {
    if (compact) return;
    const onRequest = (event: Event) => {
      const request = (event as CustomEvent<MoveBlockRequest>).detail;
      if (request.fromId === entityId) void moveBlock(request.blockIds, request.toId);
    };
    window.addEventListener(MOVE_BLOCK_EVENT, onRequest);
    return () => window.removeEventListener(MOVE_BLOCK_EVENT, onRequest);
  }, [compact, entityId, moveBlock]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    // Every save says which stored body it was made from, so a save from a window that missed
    // another window's save never overwrites it (docs/architecture/editor.md#save-pipeline).
    const versions = new BodyVersions(loadedContent);
    let taken = loadedContent; // the last body taken: what there is to keep once the editor is closed
    const scheduler = new SaveScheduler<string>({
      snapshot: () => {
        const content = JSON.stringify(editor.getJSON());
        versions.took(content);
        return (taken = content);
      },
      task: async (content) => {
        // A copy still short of text (a write failed) is finished first: saving the note would make another.
        if (conflict.id) return keepConflict();
        if (versions.isDiscarded(content)) return; // already kept in a conflict copy
        const result = await graphStore.saveContent(entityId, content, {
          baseVersions: versions.bases(),
          recreateAs: callbacks.current.recreateAs(),
        });
        if (result.conflictCopyId) {
          conflict.made(result.conflictCopyId, content, result.content);
          await keepConflict();
          return;
        }
        versions.saved(content, result.content);
        if (!editor.isDestroyed) {
          const tr = chipRemapTransaction(editor.state, result.remapped);
          if (tr) editor.view.dispatch(tr);
        }
        if (result.recreated) {
          callbacks.current.onError?.(
            new UserNotice('This was permanently deleted in another tab or window. What you typed is kept as a note.'),
          );
        }
        callbacks.current.onSaved?.(result);
      },
      onError: (error) => callbacks.current.onError?.(error),
      stage: (content) => {
        // A save still running after a conflict holds text the copy has: staged, the next start would
        // put it over the newer body this editor now shows.
        if (!versions.isDiscarded(content)) graphStore.stageEdit({ entityId, content, baseVersions: versions.bases() });
      },
    });

    /**
     * Another tab or window saved this body after this editor loaded it, so the save went to a new note.
     * Keystrokes typed meanwhile go there too; then the editor shows the stored body.
     */
    const conflict = new ConflictCopy(
      graphStore,
      () => (editor.isDestroyed ? taken : JSON.stringify(editor.getJSON())),
      (stored) => {
        if (!editor.isDestroyed) showStored(stored);
        // Other windows' blocks may have come or gone, so no editor's history holds (undo.md#moved-blocks).
        startAllOver();
        versions.reset(stored);
      },
    );
    const keepConflict = async () => {
      const copyId = await conflict.fill();
      const copy = await graphStore.getEntity(copyId);
      callbacks.current.onError?.(
        new UserNotice(
          `This note was changed in another tab or window. Your version is kept as “${copy ? getDisplayName(copy) : 'a conflict copy'}”.`,
        ),
      );
    };
    const timeline = new NoteTimeline(editor.state);
    /** Empties the undo history (docs/architecture/undo.md#moved-blocks). */
    const startOver = () => void (!editor.isDestroyed && editor.view.dispatch(timeline.startOver(editor.state)));
    /** The stored body in place of this editor's, after a save conflict. */
    const showStored = (stored: string) => {
      const json = parseContent(stored);
      const doc = json ? editor.schema.nodeFromJSON(json) : editor.schema.topNodeType.createAndFill();
      if (!doc) return;
      const tr = editor.state.tr
        .replaceWith(0, editor.state.doc.content.size, doc.content)
        .setMeta('addToHistory', false)
        .setMeta(STORE_SYNC_META, true);
      editor.view.dispatch(tr);
    };
    /** The same after a change this window made: the typing's undo history stays. */
    const showChanged = (stored: string) => {
      const tr = storedBodyTransaction(editor.state, stored);
      if (tr) editor.view.dispatch(tr);
    };
    schedulerRef.current = scheduler;

    /**
     * Move a block (a folded heading with its section), or several as one, to the end of `toId`, in one store write
     * (docs/architecture/editor.md#moving-a-block-to-another-note). The note takes no keys from the
     * start, and its edits are saved before the move: a save of a body that still holds the block,
     * landing after the move, would make a conflict copy of it. The block leaves this editor only once
     * the move is stored; if it fails, nothing changes here.
     */
    moveRef.current = async (blockIds, toId) => {
      let moved: MovedBlocks | null = null;
      const gone = blockIds.length === 1 ? 'That block is no longer in this note.' : 'Those blocks are no longer together in this note.';
      const take = () => {
        const hit = editor.isDestroyed ? null : blocksByIds(editor.state, blockIds);
        return hit && takeBlocksOut(editor.state, hit.pos, hit.range, entityId, toId);
      };
      if (editor.isDestroyed) throw new UserNotice(gone);
      // Grabbing ⋮⋮ with the mouse took the focus out of the note. It gets it back, as after a drop within it:
      // Ctrl+Z is then this move's (the typing before it is gone), not an older change outside the note.
      editor.view.focus();
      try {
        await changeBodies(graphStore, async () => {
          const out = take();
          if (!out) throw new UserNotice(gone);
          const fromContent = JSON.stringify(out.tr.doc.toJSON());
          const result = await graphStore.moveBlocks({ fromId: entityId, toId, blocks: out.blocks, fromContent, baseVersions: versions.bases() });
          moved = result;
          versions.saved(fromContent, result.fromContent);
          if (editor.isDestroyed) return;
          // Only folds or the selection can have changed meanwhile: take the block out of the note as it is now.
          const now = take();
          if (now && JSON.stringify(now.tr.doc.toJSON()) === result.fromContent) editor.view.dispatch(now.tr.scrollIntoView());
          else showChanged(result.fromContent);
        }, { startOver: true });
      } catch (error) {
        throw error instanceof MoveBlocksError ? new UserNotice(error.message) : error;
      }
      return moved!;
    };

    const onTransaction = ({ transaction }: { transaction: Transaction }) => timeline.applied(transaction, editor.state);
    editor.on('transaction', onTransaction);
    let heldFocus = false;
    const unregister = registerEditor({
      entityId,
      element: editor.view.dom,
      // Not editable takes the focus away. Given back after, so Ctrl+Z stays this note's, not the graph's.
      pause: () => {
        heldFocus = editor.view.hasFocus();
        editor.setEditable(false, false);
        return () => {
          if (!editor.isDestroyed) {
            editor.setEditable(true, false);
            if (heldFocus && (document.activeElement === document.body || document.activeElement === null)) editor.view.focus();
          }
          heldFocus = false;
        };
      },
      get heldFocus() {
        return heldFocus;
      },
      flush: () => scheduler.flush(),
      show: (stored) => {
        // Typed in just now (it opened while the change ran), or a save still running (replaced then, the
        // typing would be in neither): its save finds the body changed, and keeps both.
        if (editor.isDestroyed || scheduler.busy || versions.holds(stored)) return false;
        const differ = blocksDiffer(editor.state.doc, stored);
        showChanged(stored);
        versions.reset(stored);
        // New lists get their block ids here, which the store hasn't seen (as when a note opens).
        if (!isBlankDoc(editor.state.doc) && JSON.stringify(editor.getJSON()) !== stored) scheduler.schedule();
        return differ;
      },
      startOver,
      mark: (step) => timeline.mark(step, editor.state),
      isNext: (step, command) => !editor.isDestroyed && timeline.isNext(step, command, editor.state),
      run: (command) => void (!editor.isDestroyed && editor.commands[command]()),
    });

    // Block IDs assigned while loading (before this effect) still need persisting; a blank body
    // doesn't (see onUpdate).
    if (!isBlankDoc(editor.state.doc) && JSON.stringify(editor.getJSON()) !== loadedContent) scheduler.schedule();

    // Leaving or refreshing the page is handled for every scheduler by guardUnsavedEdits (App, or the error screen).
    // A failure is reported through onError and kept for retry (flushPendingSaves), even after unmount.
    return () => {
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
      moveRef.current = null;
      unregister();
      editor.off('transaction', onTransaction);
      void scheduler.flush().catch(() => {});
    };
  }, [editor, entityId, loadedContent, callbacks]);

  // Runs after the scheduler effect above so handed-over text schedules a save immediately.
  useEffect(() => {
    if (!editor || !draft || editor.isDestroyed) return;
    return draft.attach({
      insertPlainText: (lines, anchorPos, headPos, focus) => {
        if (editor.isDestroyed) return;
        if (lines.length > 0) {
          const nodes = lines.map((line) => editor.schema.nodes.paragraph.create(null, line ? editor.schema.text(line) : null));
          const tr = editor.state.tr.replaceWith(0, editor.state.doc.content.size, nodes);
          tr.setSelection(TextSelection.create(tr.doc, anchorPos, headPos));
          editor.view.dispatch(tr);
        }
        if (focus) editor.view.focus();
      },
    });
  }, [editor, draft]);

  return (
    <div className={compact ? 'editor-shell compact' : 'editor-shell'} ref={shellRef}>
      {!compact && editor && !editor.isDestroyed && <FindBar editor={editor} />}
      {!compact && <BlockHandle editor={editor} shellRef={shellRef} moveTargets={moveTargets} />}
      <EditorContent editor={editor} className="block-editor" />
      <SelectionToolbar editor={editor} />
      <LinkMenu editor={editor} shellRef={shellRef} />
    </div>
  );
});
