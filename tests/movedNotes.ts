// Notes in real editors on a real IndexedDB store, wired as BlockEditor and useGraphUndo wire the app's,
// for the tests of moved blocks (moved-blocks.test.ts, moved-blocks-random.test.ts). openEditors.ts is the
// app's own. BlockEditor's part of the wiring sits inside a React effect, which can't be called without a DOM,
// so it is COPIED here, and no test that uses this file notices when BlockEditor.tsx is broken. That wiring is
// guarded only by the browser flows: F79 (a move), F82 (`show` says that the blocks differ, after an Inspector
// change) and F83 (a save conflict empties every editor's history). Change the copy with the original.
// A second or third note's editor stands for a relation's notes open in the Inspector, which is wired the same.

import { Editor } from '@tiptap/core';
import { redoDepth, undoDepth } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import { extractChips, parseContent, type JSONNode } from '../src/core/tiptap';
import { contentVersion } from '../src/core/version';
import type { RemovedLink } from '../src/store/interface';
import { findBlockById } from '../src/editor/blockActions';
import { takeBlocksOut } from '../src/editor/blockMove';
import { dropBlocks } from '../src/editor/blockRangeActions';
import { BodyVersions } from '../src/editor/bodyVersions';
import { chipRemapTransaction, STORE_SYNC_META } from '../src/editor/chipSync';
import { CORE_EXTENSIONS } from '../src/editor/clearDocExt';
import { ConflictCopy } from '../src/editor/conflictCopy';
import { createEditorExtensions } from '../src/editor/extensions';
import { blocksByIds } from '../src/editor/foldExt';
import { NoteTimeline } from '../src/editor/noteTimeline';
import { changeBodies, openEditors, registerEditor, startAllOver, type OpenEditor } from '../src/editor/openEditors';
import { SaveScheduler } from '../src/editor/saveScheduler';
import { blocksDiffer, storedBodyTransaction } from '../src/editor/storedBody';
import { removedLinkStep, swapInNotes, swappedMemberStep } from '../src/inspector/memberSteps';
import { blockMoveStep, type MovedBlocks } from '../src/ui/blockMoveSteps';
import { UndoHistory, type UndoStep } from '../src/ui/undoHistory';
import { newProfile } from './helpers';

export type J = Record<string, unknown>;
const text = (value: string): J => ({ type: 'text', text: value });
/** A line; its text is its id unless given. */
export const p = (id: string, ...content: Array<J | string>): J => ({
  type: 'paragraph',
  attrs: { blockId: id },
  content: content.length ? content.map((c) => (typeof c === 'string' ? text(c) : c)) : [text(id)],
});
export const chip = (relationId: string, targetId: string, targetBlockId: string | null = null): J => ({
  type: 'relationLink',
  attrs: { relationId, targetId, targetBlockId, alias: null },
});
export const block = (type: string, id: string, ...content: J[]): J => ({ type, attrs: { blockId: id }, content });

export type Command = 'undo' | 'redo';

export interface Note {
  id: string;
  editor: Editor;
  /** Types at the end of a block's first line, as an undo event of its own. */
  type(blockId: string, value: string): Promise<void>;
  /** Puts the cursor in a block's first line. */
  cursor(blockId: string, where?: 'start' | 'middle' | 'end'): void;
  /** Selects from a place in one block's first line to a place in another's, in characters from its start (negative: from its end). */
  select(from: [string, number], to: [string, number]): void;
  /** Any change to the editor, saved; an undo event of its own. */
  change(make: (editor: Editor) => Transaction | null | void): Promise<void>;
  /** Alt+Shift+↑ (-1) or ↓ (1). */
  press(direction: -1 | 1): Promise<void>;
  /** Drags a top-level block to before another, or to the end. */
  drag(blockId: string, beforeId: string | null): Promise<void>;
  /** A block's text position and end, in its first line. */
  line(blockId: string): { from: number; to: number };
  /** Ctrl+Z or Ctrl+Shift+Z in this note. */
  key(command: Command): Promise<'graph' | 'editor' | 'nothing'>;
  canUndo(): boolean;
  canRedo(): boolean;
}

export interface World {
  note(id: string): Note;
  ids: string[];
  history: UndoHistory;
  store(): ReturnType<ReturnType<typeof newProfile>['open']>;
  /** Save failures and undo failures. */
  errors: string[];
  conflicts: string[];
  /** Move to…, or a drag onto another note's row: blocks of `from` to the end of `to`. */
  move(from: string, blockIds: string[], to: string): Promise<void>;
  /** The toast's Undo / Redo, or Ctrl+Z from outside the notes. */
  graph(command: Command): Promise<'done' | 'empty' | 'refused' | 'failed'>;
  /** A change outside the notes, so that what came before is no longer the graph's newest step. */
  other(): void;
  /** The Inspector: a link's target swapped, or a plain link removed. */
  swap(relationId: string, targetId: string): Promise<void>;
  removeLink(relationId: string): Promise<void>;
  /** Another window (a second store on the same database) moves a block. */
  moveElsewhere(from: string, blockId: string, to: string): Promise<void>;
  body(id: string): JSONNode;
  stored(id: string): Promise<JSONNode>;
  save(): Promise<void>;
  /** Every editor closed and opened again on a new store: what is saved. */
  reload(): Promise<void>;
  /** What is wrong between the notes, their links and what is saved; empty when nothing is. */
  faults(): Promise<string[]>;
  done(): Promise<void>;
}

interface Pane {
  note: Note;
  scheduler: SaveScheduler<string>;
  open: OpenEditor;
  move(blockIds: string[], toId: string): Promise<MovedBlocks>;
  close(): void;
}

/** Notes that chips in the tests point at. */
const TARGETS = ['N1', 'N2', 'N3'];

const isBlank = (doc: PMNode) => doc.childCount === 1 && doc.firstChild!.type.name === 'paragraph' && doc.firstChild!.childCount === 0;

/** Clock of the changes the tests make: seconds apart, so each is an undo event of its own. */
let clock = Date.now();
const later = () => (clock += 5000);

export async function openNotes(bodies: Record<string, J[]>): Promise<World> {
  const profile = newProfile();
  let store = profile.open();
  await store.init();
  const ids = Object.keys(bodies);
  for (const id of [...TARGETS, ...ids]) {
    await store.upsertEntity({ id, kind: 'note', title: id, content: '', props: {}, createdAt: 0, updatedAt: 0 });
  }
  for (const id of ids) {
    if (bodies[id].length) await store.saveContent(id, JSON.stringify({ type: 'doc', content: bodies[id] }));
  }

  const history = new UndoHistory();
  const errors: string[] = [];
  const conflicts: string[] = [];
  const panes = new Map<string, Pane>();
  const save = async () => {
    for (const pane of panes.values()) await pane.scheduler.flush();
  };

  const markNewest = (step: UndoStep) => {
    for (const editor of openEditors()) if (step.inNotes?.includes(editor.entityId)) editor.mark(step);
  };
  const graph: World['graph'] = async (command) => {
    await save();
    const outcome = await history[command]();
    if (outcome.kind === 'done') markNewest(outcome.step);
    if (outcome.kind === 'failed') errors.push(`${command} failed: ${String(outcome.error)}`);
    await save();
    return outcome.kind;
  };

  async function openPane(id: string): Promise<Pane> {
    const loaded = (await store.getEntity(id))!.content;
    const editor = new Editor({ element: null, enableCoreExtensions: CORE_EXTENSIONS, extensions: createEditorExtensions(), content: parseContent(loaded) ?? '' });
    // As in the app: every plugin (the history among them), with nothing to undo yet.
    editor.view.updateState(EditorState.create({ doc: editor.state.doc, plugins: editor.extensionManager.plugins }));
    const versions = new BodyVersions(loaded);
    let closed = false;
    let paused = false;

    const showStored = (stored: string) => {
      const json = parseContent(stored);
      const doc = json ? editor.schema.nodeFromJSON(json) : editor.schema.topNodeType.createAndFill()!;
      editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, doc.content).setMeta('addToHistory', false).setMeta(STORE_SYNC_META, true));
    };
    let taken = loaded;
    // A copy of BlockEditor's conflict handling: F83 guards the real call of startAllOver.
    const conflict = new ConflictCopy(store, () => (closed ? taken : JSON.stringify(editor.getJSON())), (stored) => {
      if (!closed) showStored(stored);
      startAllOver();
      versions.reset(stored);
    });
    const scheduler = new SaveScheduler<string>({
      delayMs: 100_000_000, // only flushed
      snapshot: () => {
        const content = JSON.stringify(editor.getJSON());
        versions.took(content);
        return (taken = content);
      },
      task: async (content) => {
        if (conflict.id) return void (await conflict.fill());
        if (versions.isDiscarded(content)) return;
        const result = await store.saveContent(id, content, { baseVersions: versions.bases() });
        if (result.conflictCopyId) {
          conflicts.push(result.conflictCopyId);
          conflict.made(result.conflictCopyId, content, result.content);
          return void (await conflict.fill());
        }
        versions.saved(content, result.content);
        if (!closed) {
          const tr = chipRemapTransaction(editor.state, result.remapped);
          if (tr) editor.view.dispatch(tr);
        }
      },
      onError: (error) => errors.push(`save of ${id} failed: ${String(error)}`),
    });
    const timeline = new NoteTimeline(editor.state);
    const startOver = () => void (!closed && editor.view.dispatch(timeline.startOver(editor.state)));
    const showChanged = (stored: string) => {
      const tr = storedBodyTransaction(editor.state, stored);
      if (tr) editor.view.dispatch(tr);
    };
    editor.on('update', ({ transaction }) => {
      if (transaction.getMeta(STORE_SYNC_META)) return;
      if (isBlank(transaction.doc) && !transaction.docChanged) return;
      scheduler.schedule();
    });
    editor.on('transaction', ({ transaction }) => timeline.applied(transaction, editor.state));

    const open: OpenEditor = {
      entityId: id,
      element: null as unknown as HTMLElement,
      pause: () => {
        paused = true;
        return () => void (paused = false);
      },
      get heldFocus() {
        return paused;
      },
      flush: () => scheduler.flush(),
      // A copy of BlockEditor's: F82 guards that the real one says whether the blocks differ.
      show: (stored) => {
        if (closed || scheduler.busy || versions.holds(stored)) return false;
        const differ = blocksDiffer(editor.state.doc, stored);
        showChanged(stored);
        versions.reset(stored);
        if (!isBlank(editor.state.doc) && JSON.stringify(editor.getJSON()) !== stored) scheduler.schedule();
        return differ;
      },
      startOver,
      mark: (step) => timeline.mark(step, editor.state),
      isNext: (step, command) => !closed && timeline.isNext(step, command, editor.state),
      run: (command) => void (!closed && editor.commands[command]()),
    };
    const unregister = registerEditor(open);

    const move = async (blockIds: string[], toId: string): Promise<MovedBlocks> => {
      let moved: MovedBlocks | null = null;
      const take = () => {
        const hit = closed ? null : blocksByIds(editor.state, blockIds);
        return hit && takeBlocksOut(editor.state, hit.pos, hit.range, id, toId);
      };
      await changeBodies(store, async () => {
        const out = take();
        if (!out) throw new Error('gone');
        const fromContent = JSON.stringify(out.tr.doc.toJSON());
        const result = await store.moveBlocks({ fromId: id, toId, blocks: out.blocks, fromContent, baseVersions: versions.bases() });
        moved = result;
        versions.saved(fromContent, result.fromContent);
        const now = take();
        if (now && JSON.stringify(now.tr.doc.toJSON()) === result.fromContent) editor.view.dispatch(now.tr);
        else showChanged(result.fromContent);
      }, { startOver: true });
      return moved!;
    };

    const textblock = (blockId: string) => {
      const hit = findBlockById(editor.state.doc, blockId);
      if (!hit) throw new Error(`no block ${blockId} in ${id}`);
      let { pos, node } = hit;
      while (!node.isTextblock) {
        pos += 1;
        node = editor.state.doc.nodeAt(pos)!;
      }
      return { from: pos + 1, to: pos + node.nodeSize - 1 };
    };
    const change: Note['change'] = async (make) => {
      const tr = make(editor);
      if (tr) editor.view.dispatch(tr.setTime(later()));
      await save();
    };
    const note: Note = {
      id,
      editor,
      line: textblock,
      change,
      type: (blockId, value) => change(({ state }) => state.tr.setSelection(TextSelection.create(state.doc, textblock(blockId).to)).insertText(value)),
      cursor: (blockId, where = 'end') => {
        const { from, to } = textblock(blockId);
        const at = where === 'start' ? from : where === 'end' ? to : Math.floor((from + to) / 2);
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
      },
      select: ([fromId, fromAt], [toId, toAt]) => {
        const at = (blockId: string, offset: number) => (offset < 0 ? textblock(blockId).to + offset : textblock(blockId).from + offset);
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at(fromId, fromAt), at(toId, toAt))));
      },
      press: async (direction) => {
        const key = direction < 0 ? 'ArrowUp' : 'ArrowDown';
        const event = { key, keyCode: direction < 0 ? 38 : 40, altKey: true, shiftKey: true, ctrlKey: false, metaKey: false } as KeyboardEvent;
        editor.state.plugins.some((plugin) => plugin.props.handleKeyDown?.call(plugin, editor.view, event));
        await save();
      },
      drag: (blockId, beforeId) =>
        change(({ state }) => {
          const { pos, node } = findBlockById(state.doc, blockId)!;
          const at = beforeId ? findBlockById(state.doc, beforeId)!.pos : state.doc.content.size;
          return dropBlocks(state, { from: pos, to: pos + node.nodeSize }, at);
        }),
      key: async (command) => {
        const next = command === 'undo' ? history.nextUndo() : history.nextRedo();
        if (open.isNext(next, command)) {
          await graph(command);
          return 'graph';
        }
        const before = editor.state.doc;
        open.run(command);
        await save();
        return editor.state.doc.eq(before) ? 'nothing' : 'editor';
      },
      canUndo: () => undoDepth(editor.state) > 0,
      canRedo: () => redoDepth(editor.state) > 0,
    };

    const pane: Pane = {
      note,
      scheduler,
      open,
      move,
      close: () => {
        closed = true;
        unregister();
        editor.destroy();
      },
    };
    panes.set(id, pane);
    if (!isBlank(editor.state.doc) && JSON.stringify(editor.getJSON()) !== loaded) scheduler.schedule();
    return pane;
  }

  for (const id of ids) await openPane(id);
  await save();

  /** Runs a write with the editors held, as the Inspector does, and records its undo step. */
  const hold = (write: () => Promise<void>, options?: { startOver: boolean }) => changeBodies(store, write, options);
  const inspected = async <T>(done: Promise<T>, step: (done: Promise<T>) => UndoStep) => {
    const made = step(done);
    history.record(made, done);
    await done;
    markNewest(made);
    await save();
  };

  const stored = async (id: string): Promise<JSONNode> => parseContent((await store.getEntity(id))!.content) ?? { type: 'doc', content: [] };

  const world: World = {
    ids,
    history,
    errors,
    conflicts,
    store: () => store,
    note: (id) => panes.get(id)!.note,
    move: async (from, blockIds, to) => {
      const moved = panes.get(from)!.move(blockIds, to);
      const step = blockMoveStep(store, { fromId: from, toId: to }, moved, (write) => changeBodies(store, write, { startOver: true }));
      history.record(step, moved);
      await moved;
      markNewest(step);
      await save();
    },
    graph,
    other: () => history.record({ label: 'Deleted a note', what: 'the delete', ids: [], undo: async () => {}, redo: async () => {} }),
    swap: async (relationId, targetId) => {
      const role = (await store.getRelationRoles(relationId)).find((r) => r.roleName === 'target')!;
      const to = { targetId, targetBlockId: null };
      await inspected(
        swapInNotes(hold, () => store.swapMember(role.id, to)),
        (done) => swappedMemberStep(store, role, to, done, { from: role.targetId, to: targetId }, hold),
      );
    },
    removeLink: async (relationId) => {
      const roles = await store.getRelationRoles(relationId);
      let removed!: RemovedLink;
      await inspected(
        hold(async () => void (removed = await store.removeLink(relationId))).then(() => removed),
        (done) => removedLinkStep(store, roles, done, 'link', hold),
      );
    },
    moveElsewhere: async (from, blockId, to) => {
      const elsewhere = profile.open();
      await elsewhere.init();
      const content = (await elsewhere.getEntity(from))!.content;
      const body = JSON.parse(content) as { content: Array<{ attrs: { blockId: string } }> };
      const blocks = body.content.filter((node) => node.attrs.blockId === blockId);
      const fromContent = JSON.stringify({ type: 'doc', content: body.content.filter((node) => !blocks.includes(node)) });
      await elsewhere.moveBlocks({ fromId: from, toId: to, blocks: blocks as unknown as JSONNode[], fromContent, baseVersions: [contentVersion(content)] });
      elsewhere.close();
    },
    body: (id) => panes.get(id)!.note.editor.getJSON() as JSONNode,
    stored,
    save,
    reload: async () => {
      await save();
      for (const pane of panes.values()) pane.close();
      store.close();
      store = profile.open();
      await store.init();
      history.clear();
      for (const id of ids) await openPane(id);
      await save();
    },
    faults: async () => {
      const found = [...errors];
      const hosts = new Map((await store.exportGraph()).entities.map((entity) => [entity.id, (entity as { hostId?: string }).hostId]));
      const where = new Map<string, string>();
      const seen = new Set<string>();
      for (const id of ids) {
        const own = new Set<string>();
        for (const blockId of blockIds(world.body(id))) {
          if (own.has(blockId)) found.push(`block ${blockId} twice in ${id}`);
          else if (where.has(blockId)) found.push(`block ${blockId} in both ${where.get(blockId)} and ${id}`);
          own.add(blockId);
          where.set(blockId, id);
        }
        for (const { relationId, targetId, targetBlockId } of extractChips((await store.getEntity(id))!.content)) {
          if (seen.has(relationId)) found.push(`link ${relationId} shown twice`);
          seen.add(relationId);
          const relation = await store.getEntity(relationId);
          if (!relation || relation.deletedAt != null) found.push(`[[ ]] in ${id} whose link ${relationId} is gone`);
          else if (hosts.get(relationId) !== id) found.push(`link ${relationId}: its host is ${hosts.get(relationId)}, not ${id}, which holds its [[ ]]`);
          const roles = await store.getRelationRoles(relationId);
          if (!roles.some((r) => r.roleName === 'source' && r.targetId === id)) found.push(`link ${relationId}: its source is not ${id}, which holds its [[ ]]`);
          if (!roles.some((r) => r.roleName === 'target' && r.targetId === targetId)) found.push(`link ${relationId}: the [[ ]] says ${targetId}, the link another note`);
          else if (!roles.some((r) => r.roleName === 'target' && r.targetId === targetId && (r.targetBlockId || null) === (targetBlockId || null))) {
            found.push(`link ${relationId}: the [[ ]] says block ${targetBlockId}, the link another`);
          }
        }
        if (comparable(await stored(id)) !== comparable(world.body(id))) found.push(`${id} is not saved as shown`);
      }
      // A link's [[ ]] can also be in a note no editor here shows, such as a conflict copy.
      const shown = new Set((await store.listEntities({ kind: 'note' })).flatMap((note) => extractChips(note.content).map((c) => c.relationId)));
      for (const relation of await store.listEntities({ kind: 'relation' })) {
        if (!shown.has(relation.id)) found.push(`link ${relation.id} without a [[ ]]`);
      }
      return found;
    },
    done: async () => {
      await save().catch(() => {});
      for (const pane of panes.values()) pane.close();
      store.close();
    },
  };
  return world;
}

/** Every block id of a body, in order. */
export function blockIds(node: JSONNode): string[] {
  const own = typeof node.attrs?.blockId === 'string' ? [node.attrs.blockId] : [];
  return [...own, ...(node.content ?? []).flatMap(blockIds)];
}

/** A body as text to compare: empty lines aside, which the editor adds and drops on its own. */
export function comparable(body: JSONNode): string {
  const clean = (node: JSONNode): JSONNode | null => {
    if (node.type === 'paragraph' && !node.content?.length) return null;
    if (!node.content) return node;
    return { ...node, content: node.content.map((c) => (c.type === 'text' || c.type === 'relationLink' || c.type === 'hardBreak' ? c : clean(c))).filter((c): c is JSONNode => !!c) };
  };
  return JSON.stringify(clean(body));
}

/** Every line with text of a body, as `blockId:what it holds`. */
export function lines(node: JSONNode, owner = ''): string[] {
  const id = typeof node.attrs?.blockId === 'string' ? node.attrs.blockId : owner;
  if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'codeBlock') {
    return node.content?.length ? [`${id}:${node.content.map((c) => (c.type === 'relationLink' ? `[${String(c.attrs?.relationId)}]` : c.text)).join('')}`] : [];
  }
  return (node.content ?? []).flatMap((child) => lines(child, id));
}
