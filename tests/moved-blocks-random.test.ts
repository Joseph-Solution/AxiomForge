// Random work on three notes: typing, joins, splits, moves by keys and by drag, wrappers, deletions, folds,
// blocks moved between the first two, undo and redo in each and from outside, reloads. After every step, the
// rules of docs/architecture/undo.md#moved-blocks (decision #133) are checked:
// - no block id or typed character twice, no block in two notes, every [[ ]] and its link agree, and what is
//   saved is what is shown;
// - whenever a block changes notes, no open editor has anything to undo or redo;
// - a move, its undo and its redo keep what the two notes hold;
// - only a deletion, or a note's own undo or redo, takes a link's [[ ]] away or changes its roles;
// - a note's own undo and redo change that note alone, into something it has read since a block last moved.
// A wider run, a range of seeds at a time, one process each: MOVED_BLOCKS_SEEDS=1-500 bun test tests/moved-blocks-random.test.ts

import { expect, test } from 'bun:test';
import { joinBackward } from '@tiptap/pm/commands';
import type { Node as PMNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { extractChips, type JSONNode } from '../src/core/tiptap';
import { dropBlocks } from '../src/editor/blockRangeActions';
import { setFolded } from '../src/editor/foldExt';
import { block, blockIds, chip, comparable, lines, openNotes, p, type Note, type World } from './movedNotes';
import { randomPicker } from './randomBodies';

const [FIRST, LAST] = (process.env.MOVED_BLOCKS_SEEDS ?? '1-40').split('-').map(Number);
// Without a range: 1-40, and the seeds a wider run found something with. 6277 splits a moved line inside a to-do.
const SEEDS = Array.from({ length: LAST - FIRST + 1 }, (_, i) => FIRST + i);
if (!process.env.MOVED_BLOCKS_SEEDS) SEEDS.push(6277);
const STEPS = 40;
const NOTES = ['A', 'B', 'C'];
/** The links the notes start with, each with the block it links to. No step makes another. */
const LINKS: Record<string, string | null> = { r1: null, r2: null, r5: 'a4', r6: 'a2', r7: 'b4' };

/** Which note each block is in. */
const places = (w: World) => new Map(NOTES.flatMap((id) => blockIds(w.body(id)).map((blockId) => [blockId, id] as const)));
/** The links that are whole: a [[ ]] in some note, the relation not deleted, and the roles it has. */
async function wholeLinks(w: World): Promise<Map<string, string>> {
  const shown = new Set(NOTES.flatMap((id) => extractChips(JSON.stringify(w.body(id))).map((c) => c.relationId)));
  const whole = new Map<string, string>();
  for (const id of Object.keys(LINKS)) {
    const relation = await w.store().getEntity(id);
    if (!shown.has(id) || !relation || relation.deletedAt != null) continue;
    whole.set(id, (await w.store().getRelationRoles(id)).map((role) => `${role.roleName}:${role.id}`).sort().join());
  }
  return whole;
}
/** Every line of the two notes blocks move between, whichever it is in. */
const both = (w: World) => ['A', 'B'].flatMap((id) => lines(w.body(id))).sort().join('\n');
/** Every block of those two notes as it reads; a link that follows a moved block aside. */
function blocks(w: World): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (node: JSONNode) => {
    if (typeof node.attrs?.blockId === 'string') found.set(node.attrs.blockId, JSON.stringify(node).replace(/"targetId":"[AB]"/g, '"targetId":"?"'));
    node.content?.forEach(walk);
  };
  for (const id of ['A', 'B']) walk(w.body(id));
  return found;
}

const textblocks = (doc: PMNode) => {
  const found: Array<{ pos: number; node: PMNode }> = [];
  doc.descendants((node, pos) => (node.isTextblock ? (found.push({ pos, node }), false) : true));
  return found;
};
/** Blocks that can move on their own: top-level ones and list items. */
const movable = (doc: PMNode) => {
  const found: Array<{ id: string; pos: number; node: PMNode; top: boolean }> = [];
  doc.descendants((node, pos) => {
    const top = doc.resolve(pos).depth === 0;
    const empty = node.type.name === 'paragraph' && !node.content.size;
    if (node.attrs.blockId && !empty && (top || node.type.name === 'listItem' || node.type.name === 'taskItem')) found.push({ id: node.attrs.blockId as string, pos, node, top });
    return !node.isTextblock;
  });
  return found;
};

interface Outcome {
  problems: string[];
  /** The last steps, for a failure's report. */
  trail: string;
  moves: number;
}

async function run(seed: number): Promise<Outcome> {
  const { next } = randomPicker(seed);
  const n = (below: number) => Math.floor(next() * below);
  let token = 0;
  // A character of its own each time, so that text which is there twice shows.
  const word = () => String.fromCharCode(0x4e00 + token++);
  const words = () => word() + word() + word();
  const w = await openNotes({
    A: [p('a1', words()), p('a2', words(), chip('r1', 'N1')), p('a3', words(), chip('r5', 'A', 'a4')), p('a4', words()), p('a5', words())],
    B: [p('b1', words()), block('bulletList', 'bl', block('listItem', 'bi1', p('bp1', words(), chip('r2', 'N2'))), block('listItem', 'bi2', p('bp2', words()))), p('b4', words())],
    C: [p('c1', 'cites ', chip('r6', 'A', 'a2'), chip('r7', 'B', 'b4')), p('c2', words()), p('c3', words())],
  });
  const problems = new Set<string>();
  const trail: string[] = [];
  let moves = 0;
  /** What each note has read since a block last changed notes. */
  let read = new Map<string, Set<string>>();
  const restart = () => (read = new Map(NOTES.map((id) => [id, new Set([comparable(w.body(id))])])));
  restart();
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void (String(args[0]).includes('AxiomForge') ? problems.add(`warning: ${String(args[0])}`) : warn(...args));

  /** After a step that can't delete links: every one that was whole still is, with the same roles. */
  const keptLinks = async (before: Map<string, string>, name: string) => {
    const after = await wholeLinks(w);
    for (const [id, roles] of before) if (after.get(id) !== roles) problems.add(`${name}: link ${id} or a role of it is gone`);
  };

  const check = async () => {
    // The host and target block ids of every link, against what is saved.
    for (const fault of await w.faults()) problems.add(fault.replace(/[0-9A-Z]{20,}/g, '…'));
    const at = places(w);
    for (const id of NOTES) {
      for (const { relationId, targetId, targetBlockId } of extractChips((await w.store().getEntity(id))!.content)) {
        if (!(relationId in LINKS)) problems.add('a link that was not there');
        else if ((targetBlockId || null) !== LINKS[relationId]) problems.add(`link ${relationId} links to block ${targetBlockId}`);
        const holder = targetBlockId ? at.get(targetBlockId) : undefined;
        if (holder && holder !== targetId) problems.add(`link ${relationId} did not follow its block`);
      }
    }
    const typed = both(w).match(/[\u4e00-\u9fff]/g) ?? [];
    if (new Set(typed).size < typed.length) problems.add('text twice');
    if (w.conflicts.splice(0).length) problems.add('a conflict copy');
  };

  /** A step of its own note's undo history: that note alone, and nothing it has not read since a block moved. */
  const own = async (note: Note, did: 'editor' | 'nothing' | 'graph', others: string) => {
    if (did !== 'editor') return;
    if (!read.get(note.id)!.has(comparable(w.body(note.id)))) problems.add('a note’s own undo gave what it has not read since a block moved');
    if (NOTES.filter((id) => id !== note.id).map((id) => comparable(w.body(id))).join() !== others) problems.add('a note’s own undo changed another note');
  };

  for (let i = 0; i < STEPS && !problems.size; i++) {
    const roll = next();
    const id = roll < 0.5 ? 'A' : roll < 0.85 ? 'B' : 'C';
    const note = w.note(id);
    const { editor } = note;
    const all = textblocks(editor.state.doc);
    const written = all.filter((l) => l.node.content.size);
    const line = written.length ? written[n(written.length)] : all[0];
    const was = places(w);
    const [text, trees] = [both(w), blocks(w)];
    const others = NOTES.filter((x) => x !== id).map((x) => comparable(w.body(x))).join();
    const action = n(22);
    let name = '';
    /** It only moves blocks, or does nothing: what the two notes hold stays. */
    let keeps = false;
    /** It can take a [[ ]] out: a deletion, or the note's own undo or redo. */
    let deletes = false;
    const linked = await wholeLinks(w);
    const at = (offset: number) => editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, line.pos + 1 + offset)));
    try {
      if (action <= 2) {
        name = 'type';
        await note.change(({ state }) => state.tr.setSelection(TextSelection.create(state.doc, line.pos + line.node.nodeSize - 1)).insertText(word()));
      } else if (action === 3) {
        name = 'select across and delete';
        deletes = true;
        const other = written[n(written.length)];
        if (other) {
          const [x, y] = [line.pos + 1 + n(line.node.content.size + 1), other.pos + 1 + n(other.node.content.size + 1)];
          if (x !== y) await note.change(({ state }) => state.tr.delete(Math.min(x, y), Math.max(x, y)));
        }
      } else if (action === 4) {
        name = 'backspace join';
        at(0);
        await note.change(() => void joinBackward(editor.state, (tr) => editor.view.dispatch(tr)));
      } else if (action === 5) {
        name = 'split';
        if (line.node.content.size > 1) await note.change(({ state }) => state.tr.split(line.pos + 2 + n(line.node.content.size - 1)));
      } else if (action <= 8) {
        name = 'alt+shift+arrow';
        at(n(line.node.content.size + 1));
        await note.press(next() < 0.5 ? -1 : 1);
      } else if (action === 9) {
        name = 'drag';
        const tops = movable(editor.state.doc).filter((b) => b.top);
        if (tops.length > 1) {
          const from = tops[n(tops.length)];
          const to = tops[n(tops.length)];
          const end = next() < 0.3;
          await note.change(({ state }) => dropBlocks(state, { from: from.pos, to: from.pos + from.node.nodeSize }, end ? state.doc.content.size : to.pos));
        }
      } else if (action === 10) {
        name = next() < 0.5 ? 'to-do' : 'quote';
        at(0);
        await note.change(() => void (name === 'to-do' ? editor.commands.toggleTaskList() : editor.commands.toggleBlockquote()));
      } else if (action === 11) {
        name = 'delete block';
        deletes = true;
        const tops = movable(editor.state.doc).filter((b) => b.top);
        if (tops.length > 1) {
          const gone = tops[n(tops.length)];
          await note.change(({ state }) => state.tr.delete(gone.pos, gone.pos + gone.node.nodeSize));
        }
      } else if (action === 12) {
        name = 'fold';
        const found = movable(editor.state.doc);
        if (found.length) setFolded(editor.view, found[n(found.length)].id, next() < 0.7);
      } else if (action <= 15) {
        const command = action === 15 ? 'redo' : 'undo';
        const did = await note.key(command);
        name = `${command === 'undo' ? 'Ctrl+Z' : 'Ctrl+Shift+Z'} (${did})`;
        keeps = did === 'graph';
        deletes = did === 'editor';
        await own(note, did, others);
      } else if (action <= 18) {
        const found = movable(editor.state.doc);
        if (id !== 'C' && found.length) {
          const k = n(found.length);
          const ids = [found[k].id];
          const after = found[k].top && next() < 0.3 ? found.slice(k + 1).find((b) => b.top) : undefined;
          if (after && after.pos === found[k].pos + found[k].node.nodeSize) ids.push(after.id);
          name = `move ${ids.length}`;
          keeps = true;
          await w.move(id, ids, id === 'A' ? 'B' : 'A');
        }
      } else if (action <= 20) {
        const command = action === 19 ? 'undo' : 'redo';
        name = `toast ${command}`;
        keeps = true;
        await w.graph(command);
      } else if (next() < 0.5) {
        name = 'other change';
        w.other();
      } else if (next() < 0.3) {
        name = 'reload';
        keeps = true;
        await w.reload();
        restart();
      }
      await w.save();
    } catch (error) {
      // A move the editor or the store refuses is no failure; anything else is.
      const message = (error as Error).message;
      if (!/^gone$|can.t be added|no longer|Nothing was moved/.test(message)) problems.add(`${name}: threw ${message.slice(0, 80)}`);
    }
    trail.push(`${i} ${id} ${name}`);
    if (!deletes) await keptLinks(linked, name);

    const now = places(w);
    if ([...now].some(([blockId, note]) => (was.get(blockId) ?? note) !== note)) {
      moves++;
      for (const each of NOTES) if (w.note(each).canUndo() || w.note(each).canRedo()) problems.add(`${name}: a block moved, and ${each} still has something to undo or redo`);
      restart();
    }
    if (keeps) {
      if (both(w) !== text) problems.add(`${name}: the two notes hold other text`);
      const after = blocks(w);
      for (const [blockId, tree] of trees) {
        const kept = after.get(blockId);
        // Lists, quotes and their items come and go, or keep other lines, with what is moved in and out of them.
        const wrapper = /^\{"type":"(bulletList|orderedList|taskList|blockquote|listItem)"/.test(tree);
        // A to-do item keeps its tick, whatever it holds.
        const read = (block: string) => (block.startsWith('{"type":"taskItem"') ? JSON.stringify((JSON.parse(block) as JSONNode).attrs) : block);
        if (kept !== undefined && !wrapper && read(kept) !== read(tree)) problems.add(`${name}: a block reads differently`);
      }
    }
    for (const each of NOTES) read.get(each)!.add(comparable(w.body(each)));
    await check();
  }

  // Everything each note can undo, then redo: it ends as it was, and no other note changed.
  for (const id of NOTES) {
    if (problems.size) break;
    const note = w.note(id);
    const rest = () => NOTES.filter((x) => x !== id).map((x) => comparable(w.body(x))).join();
    const [before, others] = [comparable(w.body(id)), rest()];
    let undone = 0;
    while (undone < 200 && note.editor.commands.undo()) {
      undone++;
      await w.save();
      await own(note, 'editor', others);
      await check();
    }
    while (undone-- > 0 && note.editor.commands.redo()) {
      await w.save();
      await check();
    }
    if (comparable(w.body(id)) !== before) problems.add('redoing everything does not give the note back');
  }
  if (!problems.size) {
    const before = NOTES.map((id) => comparable(w.body(id)));
    const linked = await wholeLinks(w);
    await w.reload();
    await keptLinks(linked, 'the last reload');
    await check();
    if (NOTES.some((id, i) => comparable(w.body(id)) !== before[i])) problems.add('a reload changed a note');
  }
  console.warn = warn;
  await w.done();
  return { problems: [...problems], trail: trail.slice(-8).join(' | '), moves };
}

test('random work on three notes, with blocks moving between them, never doubles, loses or re-imports anything', async () => {
  const failures: string[] = [];
  let moves = 0;
  for (const seed of SEEDS) {
    const outcome = await run(seed);
    moves += outcome.moves;
    if (outcome.problems.length) failures.push(`seed ${seed}: ${outcome.problems.join('; ')} (${outcome.trail})`);
    // Lets the timers Tiptap sets for every change run, which hold that change's documents.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(failures.slice(0, 5)).toEqual([]);
  expect(failures.length).toBe(0);
  // The sequences do move blocks, about as often as they were written to.
  expect(moves).toBeGreaterThan(SEEDS.length * 2);
}, 600_000);
