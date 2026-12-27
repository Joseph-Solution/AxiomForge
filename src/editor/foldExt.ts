// Folding and moving blocks (docs/architecture/editor.md#folding-and-moving-blocks). The rules are in
// outline.ts; this keeps which blocks are folded, draws it, and wires the keys and the drop.
//
// Folds are view state: decorations, never an edit, so folding saves nothing and undo never sees it.
// They last for the session, per note (switching notes keeps them, a reload doesn't; decision #83).

import { Extension } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { Slice } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { dropPoint } from '@tiptap/pm/transform';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { BLOCK_ID_ATTR } from './blockIdExt';
import { linkPluginKey } from './relationLinkExt';
import { slashPluginKey } from './slashCommands';
import { activeFolds, enterAfterFold, foldAt, foldAtLineEnd, foldTarget, foldsEntered, foldsTakingIn, lineEndOf, markCursor, MOVED_META, moveBlock, outsideFolds, selectionOutOfFold, type Fold } from './outline';
import { findBlockById } from './blockActions';
import { dropBlocks } from './blockRangeActions';
import { rangeOfIds, selectedBlocks, type BlockRange } from './blockRange';
import { dispatchOwnStep } from './ownStep';

interface FoldState {
  folded: ReadonlySet<string>;
  folds: Fold[];
  decorations: DecorationSet;
}

type FoldMeta = { fold: string } | { unfold: string };

export const foldKey = new PluginKey<FoldState>('axiomforgeFold');

/** The folds of each note this session, by note id. */
const sessionFolds = new Map<string, ReadonlySet<string>>();

export const HIDDEN_CLASS = 'fold-hidden';

function decorate(state: EditorState, folds: Fold[]): DecorationSet {
  if (folds.length === 0) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  for (const fold of folds) {
    decorations.push(Decoration.node(fold.pos, fold.pos + fold.node.nodeSize, { class: 'is-folded' }));
    for (const range of fold.hidden) decorations.push(Decoration.node(range.from, range.to, { class: HIDDEN_CLASS }));
    // "…" at the end of the folded line: it says something is hidden, and a click shows it.
    const lineEnd = lineEndOf(fold);
    const id = fold.node.attrs[BLOCK_ID_ATTR] as string;
    decorations.push(
      Decoration.widget(
        lineEnd,
        (view) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'fold-more';
          button.textContent = '…';
          button.title = 'Unfold';
          button.setAttribute('aria-label', 'Unfold');
          button.contentEditable = 'false';
          button.addEventListener('mousedown', (event) => event.preventDefault());
          button.addEventListener('click', () => setFolded(view, id, false));
          return button;
        },
        { side: 1, key: `fold-${id}`, ignoreSelection: true },
      ),
    );
  }
  return DecorationSet.create(state.doc, decorations);
}

function build(state: EditorState, folded: ReadonlySet<string>): FoldState {
  const folds = activeFolds(state.doc, folded);
  return { folded, folds, decorations: decorate(state, folds) };
}

export function foldState(state: EditorState): FoldState | undefined {
  return foldKey.getState(state);
}

export function isFolded(state: EditorState, blockId: string): boolean {
  return foldState(state)?.folded.has(blockId) ?? false;
}

/** Folds or unfolds a block. Not an edit: nothing is saved and undo doesn't see it. */
export function setFolded(view: EditorView, blockId: string, folded: boolean): void {
  if (isFolded(view.state, blockId) === folded) return;
  const meta: FoldMeta = folded ? { fold: blockId } : { unfold: blockId };
  const tr = view.state.tr.setMeta(foldKey, meta).setMeta('addToHistory', false);
  const block = folded ? findBlockById(view.state.doc, blockId) : null;
  const fold = block && foldAt(view.state.doc, block.pos);
  const out = fold && selectionOutOfFold(view.state, fold);
  if (out) tr.setSelection(out);
  view.dispatch(tr);
}

/** Whether the block at `pos` has something a fold would hide (the handle shows its arrow then). */
export const canFold = (state: EditorState, pos: number) => foldAt(state.doc, pos) !== null;

export const foldPlugin = (getNoteId: () => string | null) =>
  new Plugin<FoldState>({
    key: foldKey,
    state: {
      init: (_config, state) => build(state, sessionFolds.get(getNoteId() ?? '') ?? new Set()),
      apply: (tr: Transaction, value, _old, state) => {
        const meta = tr.getMeta(foldKey) as FoldMeta | undefined;
        let folded = value.folded;
        if (meta) {
          const next = new Set(folded);
          if ('fold' in meta) next.add(meta.fold);
          else next.delete(meta.unfold);
          folded = next;
        }
        if (folded === value.folded && !tr.docChanged && !tr.selectionSet) return value;
        let next = folded === value.folded && !tr.docChanged ? value : build(state, folded);
        // Nothing hidden is edited: a fold the cursor goes into opens (arrow keys, a block link
        // opened at a hidden block, an undo). And an edit hides nothing that was visible: a fold
        // that took in another block opens (outline.ts, foldsTakingIn).
        const entered = foldsEntered(state, next.folds);
        if (tr.docChanged) entered.push(...foldsTakingIn(value.folds, next.folds));
        if (entered.length > 0) {
          const open = new Set(next.folded);
          for (const fold of entered) open.delete(fold.node.attrs[BLOCK_ID_ATTR] as string);
          next = build(state, open);
        }
        return next;
      },
    },
    view: () => ({
      update: (view) => {
        const noteId = getNoteId();
        if (noteId) sessionFolds.set(noteId, foldKey.getState(view.state)!.folded);
      },
    }),
    props: {
      decorations: (state) => foldKey.getState(state)?.decorations,
      // A block dragged by its handle never lands in what a fold hides; a folded heading takes its
      // section along, and several blocks go as one (startBlockDrag gives them as the slice).
      handleDrop: (view, event, slice, moved) => {
        const dragging = view.dragging as { slice: Slice; move: boolean; section?: { from: number; to: number } } | null;
        const folds = foldKey.getState(view.state)?.folds ?? [];
        if (!dragging || !moved || (folds.length === 0 && !dragging.section)) return false;
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (!at) return false;
        const point = dropPoint(view.state.doc, at.pos, slice) ?? at.pos;
        const insert = outsideFolds(point, folds);
        const source = dragging.section ?? { from: view.state.selection.from, to: view.state.selection.to };
        if (!dragging.section && insert === point) return false; // ProseMirror's own drop does it
        event.preventDefault();
        const tr = dropBlocks(view.state, source, insert); // null: onto itself
        if (!tr) return true;
        // A folded heading moved with its section is still one block.
        if (!severalBlocks(view.state)) tr.setSelection(NodeSelection.create(tr.doc, tr.selection.from));
        view.dispatch(tr.setMeta('uiEvent', 'drop'));
        view.focus();
        return true;
      },
    },
  });

/**
 * A move's undo step ends where its cursor is (outline.ts, markCursor), also after what other plugins add to
 * the move (the empty line at the end of a note), so that a redo puts the cursor back in the block that moved.
 */
const redoCursorPlugin = () =>
  new Plugin({
    appendTransaction(transactions, _old, state) {
      // ProseMirror never hands a plugin what it appended itself, so this does not answer its own change.
      const moved = transactions.some((tr) => (tr.getMeta('appendedTransaction') ?? tr).getMeta(MOVED_META));
      return moved ? markCursor(state.tr) : null;
    },
  });

const menuOpen = (state: EditorState) =>
  [slashPluginKey, linkPluginKey].some((key) => (key.getState(state) as { active?: boolean } | undefined)?.active === true);

export interface FoldOptions {
  getNoteId: () => string | null;
}

export const Folding = Extension.create<FoldOptions>({
  name: 'folding',
  priority: 1100, // before list and paragraph Enter, and before KeepBlockOnEnter

  addOptions() {
    return { getNoteId: () => null };
  },

  // A drop is an undo step of its own, ProseMirror's (one block, nothing folded) and dropBlocks' alike. Here and
  // not in handleDrop: ProseMirror's drop is dispatched after that has returned. A drop that leaves the note as
  // it was (a block onto itself) closes nothing, or it would always leave a Ctrl+Z that does nothing.
  dispatchTransaction({ transaction, next }) {
    if (transaction.getMeta('uiEvent') !== 'drop' || transaction.doc.eq(transaction.before)) return next(transaction);
    next(closeHistory(transaction));
    next(closeHistory(this.editor.state.tr));
  },

  addProseMirrorPlugins() {
    return [foldPlugin(() => this.options.getNoteId()), redoCursorPlugin()];
  },

  addKeyboardShortcuts() {
    const folds = () => foldKey.getState(this.editor.state)?.folds ?? [];
    const run = (tr: Transaction | null) => {
      if (tr) this.editor.view.dispatch(tr);
      return !!tr;
    };
    const toggle = (fold: boolean) => {
      const target = foldTarget(this.editor.state);
      const id = target?.node.attrs[BLOCK_ID_ATTR];
      if (typeof id !== 'string' || (fold && !canFold(this.editor.state, target!.pos))) return false;
      setFolded(this.editor.view, id, fold);
      return true;
    };
    // At the top or bottom there is nowhere to go: the keys still do nothing else. An open `/`
    // or `[[` menu keeps them (its line would move away from it). A move is an undo step of its own,
    // apart from what is typed right before and after (docs/architecture/undo.md#one-step-of-its-own).
    const move = (direction: -1 | 1) => {
      if (menuOpen(this.editor.state)) return false;
      const tr = moveBlock(this.editor.state, direction, folds(), severalBlocks(this.editor.state));
      if (tr) dispatchOwnStep(this.editor.view, tr);
      return true;
    };
    return {
      'Alt-Shift-ArrowUp': () => move(-1),
      'Alt-Shift-ArrowDown': () => move(1),
      'Mod-Shift-[': () => toggle(true),
      'Mod-Shift-]': () => toggle(false),
      // An open `/` or `[[` menu answers Enter itself (its cursor can be at the end of a folded line).
      Enter: () => !menuOpen(this.editor.state) && run(enterAfterFold(this.editor.state, folds())),
      // Delete at the end of a folded line would pull hidden text up into it: it shows the fold instead.
      Delete: () => {
        const fold = foldAtLineEnd(this.editor.state, folds());
        if (!fold) return false;
        setFolded(this.editor.view, fold.node.attrs[BLOCK_ID_ATTR] as string, false);
        return true;
      },
    };
  },
});

/** The blocks the selection covers, when there are several (blockRange.ts), as the note's folds make them up. */
export const severalBlocks = (state: EditorState): BlockRange | null => selectedBlocks(state, foldState(state)?.folds ?? []);

export interface BlocksToTake {
  /** The first of them. */
  pos: number;
  /** All of them, hidden ones too; null for one block alone. */
  range: { from: number; to: number } | null;
  /** The same, when there are several. */
  several: BlockRange | null;
}

/** What ⋮⋮ on the block at `pos` acts on: the blocks selected with it, or that one (a folded heading with its section). */
export function blocksAt(state: EditorState, pos: number): BlocksToTake {
  const several = severalBlocks(state);
  if (several && pos >= several.from && pos < several.to) return { pos: several.from, range: several, several };
  return { pos, range: dragSection(state, pos), several: null };
}

/** The same, found again by their ids; null if they aren't all there, next to each other. */
export function blocksByIds(state: EditorState, ids: readonly string[]): BlocksToTake | null {
  if (ids.length === 1) {
    const hit = findBlockById(state.doc, ids[0]);
    return hit && { pos: hit.pos, range: dragSection(state, hit.pos), several: null };
  }
  const several = rangeOfIds(state.doc, ids, foldState(state)?.folds ?? []);
  return several && { pos: several.from, range: several, several };
}

/** For the block handle's drag: a folded heading is dragged with what it hides. */
export function dragSection(state: EditorState, pos: number): { from: number; to: number } | null {
  const node = state.doc.nodeAt(pos);
  const id = node?.attrs[BLOCK_ID_ATTR];
  if (!node || node.type.name !== 'heading' || typeof id !== 'string' || !isFolded(state, id)) return null;
  const fold = foldState(state)?.folds.find((f) => f.pos === pos);
  return fold ? { from: pos, to: fold.to } : null;
}
