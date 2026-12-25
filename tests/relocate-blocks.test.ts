// Undoing a move between notes (T1.12): where blocks go back to (src/core/blockMove.ts), showing the new
// body in an open editor (src/editor/storedBody.ts), and which Ctrl+Z is the move's (noteTimeline.ts,
// openEditors.ts). The store's rules are in the contract (storeContract.ts, "moved blocks put back").

import { describe, expect, spyOn, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { history, redo, undo, undoDepth } from '@tiptap/pm/history';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { END_OF_BODY, movedIds, putBlocks, takeBlocks, type BlockPlace } from '../src/core/blockMove';
import { isBody, type JSONNode } from '../src/core/tiptap';
import type { Entity } from '../src/core/types';
import { findBlockById } from '../src/editor/blockActions';
import { takeBlocksOut } from '../src/editor/blockMove';
import { createEditorExtensions } from '../src/editor/extensions';
import { NoteTimeline } from '../src/editor/noteTimeline';
import { changeBodies, editorOfKey, registerEditor, type OpenEditor } from '../src/editor/openEditors';
import { blocksDiffer, storedBodyTransaction } from '../src/editor/storedBody';
import { blockMoveStep, type MovedBlocks } from '../src/ui/blockMoveSteps';
import { TaskQueue } from '../src/ui/taskQueue';
import { randomBody, randomPicker } from './randomBodies';

const schema = getSchema(createEditorExtensions());
const p = (id: string, text = id): JSONNode => ({ type: 'paragraph', attrs: { blockId: id }, ...(text ? { content: [{ type: 'text', text }] } : {}) });
const block = (type: string, id: string, ...content: JSONNode[]): JSONNode => ({ type, attrs: { blockId: id }, content });
const li = (id: string, ...content: JSONNode[]) => block('listItem', id, ...content);
const ul = (id: string, ...items: JSONNode[]) => block('bulletList', id, ...items);
const doc = (...content: JSONNode[]) => JSON.stringify({ type: 'doc', content });
/** `type#id(children)` for every block. */
const outline = (content: string): string => {
  const draw = (node: JSONNode): string => {
    const inside = (node.content ?? []).filter((n) => !['text', 'hardBreak', 'relationLink'].includes(n.type!)).map(draw).join(' ');
    return `${node.type}#${node.attrs?.blockId ?? ''}${inside ? `(${inside})` : ''}`;
  };
  return (JSON.parse(content).content as JSONNode[]).map(draw).join(' ');
};
/** Every block holds what the editor's schema allows there, in that order. (Not marks: the random bodies mix some it wouldn't.) */
const checkValid = (content: string) => {
  const root = schema.nodeFromJSON(JSON.parse(content));
  const check = (node: typeof root) => {
    if (!node.type.contentMatch.matchFragment(node.content)?.validEnd) throw new Error(`${node.type.name} can't hold this: ${content}`);
    node.forEach(check);
  };
  check(root);
};

describe('blocks put back where they were', () => {
  /** Every block has an id, as in a note the editor saved. */
  const withIds = (body: JSONNode): JSONNode => {
    let n = 0;
    const walk = (node: JSONNode): JSONNode =>
      node.type === 'text' || node.type === 'hardBreak'
        ? node
        : { ...node, attrs: { ...node.attrs, blockId: `b${n++}` }, ...(node.content ? { content: node.content.map(walk) } : {}) };
    return { ...body, content: body.content!.map(walk) };
  };

  test('any block of any note, or two in a row: out and back leaves the note exactly as it was', () => {
    for (let seed = 1; seed <= 400; seed++) {
      // Read through the editor's schema, so every body is one it can hold.
      const root = schema.nodeFromJSON(withIds(randomBody(seed, 2)));
      const stored = JSON.stringify(root.toJSON());
      const { pick, next } = randomPicker(seed * 7919);
      const blocks: Array<{ id: string; from: number; to: number }> = [];
      root.descendants((node, pos) => {
        if (node.isText || node.type.name === 'hardBreak' || node.type.name.endsWith('List')) return true;
        const { parent } = root.resolve(pos);
        // The handle never takes an item's first line alone: it stands for the item.
        if (parent.type.name.endsWith('Item') && parent.firstChild === node) return true;
        blocks.push({ id: node.attrs.blockId as string, from: pos, to: pos + node.nodeSize });
        return true;
      });
      const first = pick(blocks);
      const after = next() < 0.5 ? root.resolve(first.to).nodeAfter : null;
      const ids = [first.id, ...(after ? [after.attrs.blockId as string] : [])];
      const range = { from: first.from, to: first.to + (after?.nodeSize ?? 0) };

      const taken = takeBlocks(stored, ids)!;
      const left = JSON.stringify(taken.left);
      checkValid(left);
      expect(putBlocks(left, taken.blocks, taken.place)).toBe(stored);

      // The editor takes the same blocks out, and leaves the same note.
      const out = takeBlocksOut(EditorState.create({ schema, doc: root }), first.from, range, 'A', 'B')!;
      expect(movedIds(out.blocks)).toEqual(ids);
      expect(outline(JSON.stringify(out.tr.doc.toJSON()))).toBe(outline(left));
    }
  });

  /** `ids`, which were in `stored`, put back in `now`. */
  const back = (stored: string, ids: string[], now: string, has = takeBlocks(stored, ids)!.blocks) => {
    const result = putBlocks(now, has, takeBlocks(stored, ids)!.place)!;
    expect(isBody(result)).toBe(true);
    checkValid(result);
    return outline(result);
  };

  test('beside the nearest neighbour still there', () => {
    const stored = doc(p('a'), p('b'), p('m'), p('c'), p('d'));
    expect(back(stored, ['m'], doc(p('a'), p('d')))).toBe('paragraph#a paragraph#m paragraph#d');
    expect(back(stored, ['m'], doc(p('x'), p('c'), p('b')))).toBe('paragraph#x paragraph#c paragraph#b paragraph#m');
    expect(back(stored, ['m'], doc(p('x'), p('c')))).toBe('paragraph#x paragraph#m paragraph#c');
    // None left: at the end, before the empty lines.
    expect(back(stored, ['m'], doc(p('x'), p('y'), p('z', '')))).toBe('paragraph#x paragraph#y paragraph#m paragraph#z');
    expect(back(stored, ['m'], '')).toBe('paragraph#m');
    // A neighbour that is a list item now: beside its list.
    expect(back(stored, ['m'], doc(ul('l', li('b', p('bp'))), p('d')))).toBe('bulletList#l(listItem#b(paragraph#bp)) paragraph#m paragraph#d');
  });

  test('a list item: into its list, or in a list again when that is gone', () => {
    const stored = doc(p('a'), ul('l', li('i1', p('p1')), li('i2', p('p2'), ul('n', li('i3', p('p3'))))));
    expect(back(stored, ['i2'], doc(p('a'), ul('l', li('i1', p('p1')), li('x', p('xp')))))).toBe(
      'paragraph#a bulletList#l(listItem#i1(paragraph#p1) listItem#i2(paragraph#p2 bulletList#n(listItem#i3(paragraph#p3))) listItem#x(paragraph#xp))',
    );
    expect(back(stored, ['i3'], doc(p('a'), ul('l', li('i1', p('p1')))))).toBe('paragraph#a bulletList#l(listItem#i1(paragraph#p1) listItem#i3(paragraph#p3))');
    expect(back(stored, ['i3'], doc(p('a')))).toBe('paragraph#a bulletList#n(listItem#i3(paragraph#p3))');
    expect(back(stored, ['i2'], doc(p('a')))).toBe('paragraph#a bulletList#l(listItem#i2(paragraph#p2 bulletList#n(listItem#i3(paragraph#p3))))');
  });

  test('a block turned into another kind in the other note still fits', () => {
    const stored = doc(p('a'), ul('l', li('i1', p('p1')), li('i2', p('p2'))), p('b'));
    // An item that is a plain line now: beside the list, on the side it was.
    expect(back(stored, ['i2'], doc(p('a'), ul('l', li('i1', p('p1'))), p('b')), [{ node: p('i2'), list: null }])).toBe(
      'paragraph#a bulletList#l(listItem#i1(paragraph#p1)) paragraph#i2 paragraph#b',
    );
    const todo = { type: 'taskItem', attrs: { blockId: 'i1', checked: true }, content: [p('p1')] };
    expect(back(stored, ['i1'], doc(p('a'), ul('l', li('i2', p('p2')))), [{ node: todo, list: 'taskList' }])).toBe(
      'paragraph#a taskList#(taskItem#i1(paragraph#p1)) bulletList#l(listItem#i2(paragraph#p2))',
    );
    // A line that is an item now: in a list of its own.
    expect(back(stored, ['b'], doc(p('a')), [{ node: li('b', p('bp')), list: 'orderedList' }])).toBe('paragraph#a orderedList#(listItem#b(paragraph#bp))');
  });

  test("a quote that went with its only line comes back; nothing goes before an item's own line", () => {
    const stored = doc(p('a'), block('blockquote', 'q', p('m')), p('b'));
    expect(back(stored, ['m'], doc(p('a'), p('b')))).toBe('paragraph#a blockquote#q(paragraph#m) paragraph#b');
    const nested = doc(ul('l', li('i', p('line'), ul('n', li('m', p('mp'))), p('after'))));
    expect(back(nested, ['n'], doc(ul('l', li('i', p('after')))))).toBe('bulletList#l(listItem#i(paragraph#after bulletList#n(listItem#m(paragraph#mp))))');
  });

  test('never twice, never into what is no document, and only if all of them are there', () => {
    const stored = doc(p('a'), p('m'));
    const { blocks, place } = takeBlocks(stored, ['m'])!;
    expect(putBlocks(stored, blocks, place)).toBeNull();
    expect(putBlocks('plain text', blocks, place)).toBeNull();
    expect(takeBlocks(stored, ['m', 'gone'])).toBeNull();
    expect(takeBlocks(stored, [])).toBeNull();
    expect(takeBlocks('plain text', ['m'])).toBeNull();
    expect(putBlocks(doc(p('z')), blocks, END_OF_BODY)).toBe(doc(p('z'), p('m')));
  });

  test('one wanted block inside another goes with it; an item keeps a first line', () => {
    const inside = takeBlocks(doc(ul('l', li('i', p('line'), p('m')))), ['i', 'm'])!;
    expect(inside.blocks.map(({ node }) => node.attrs!.blockId)).toEqual(['i']);
    expect(outline(JSON.stringify(inside.left))).toBe('paragraph#');
    const first = takeBlocks(doc(ul('l', li('i', p('line'), ul('n', li('j', p('jp')))))), ['line'])!;
    expect(outline(JSON.stringify(first.left))).toBe('bulletList#l(listItem#i(paragraph# bulletList#n(listItem#j(paragraph#jp))))');
  });
});

/** An editor's state with its typing history, as the app's editor has it. */
function note(content: string) {
  let state = EditorState.create({ schema, doc: schema.nodeFromJSON(JSON.parse(content)), plugins: [history()] });
  const timeline = new NoteTimeline(state);
  const apply = (tr: Transaction) => {
    state = state.apply(tr);
    timeline.applied(tr, state);
  };
  return {
    isNext: (step: object | null, command: 'undo' | 'redo') => timeline.isNext(step, command, state),
    mark: (step: object) => timeline.mark(step, state),
    depth: () => undoDepth(state),
    json: () => JSON.stringify(state.doc.toJSON()),
    text: () => state.doc.textBetween(0, state.doc.content.size, '|'),
    /** Typed at the end of a block; `at` is the time, so typing seconds apart makes separate events. */
    type: (id: string, text: string, at?: number) => {
      const hit = findBlockById(state.doc, id)!;
      const tr = state.tr.insertText(text, hit.pos + hit.node.nodeSize - 1);
      apply(at === undefined ? tr : tr.setTime(at));
    },
    undo: () => undo(state, apply),
    redo: () => redo(state, apply),
    /** Moves a block out, as the editor does. */
    take: (id: string) => {
      apply(takeBlocksOut(state, findBlockById(state.doc, id)!.pos, null, 'A', 'B')!.tr);
      apply(timeline.startOver(state));
    },
    /** The note shows what is stored after a change that moves nothing. */
    change: (stored: string) => {
      const tr = storedBodyTransaction(state, stored);
      if (tr) apply(tr);
    },
    /** The note shows what is stored after blocks moved. */
    show: (stored: string) => {
      const tr = storedBodyTransaction(state, stored);
      if (tr) apply(tr);
      apply(timeline.startOver(state));
    },
  };
}

describe('the open note after a move and its undo', () => {
  test('reads as stored, and has nothing to undo or redo: not what was typed before, nor in the block since', () => {
    const n = note(doc(p('a', 'one'), p('m', 'moves'), p('b', 'two'), p('end', '')));
    n.type('a', '!');
    n.type('m', '!');
    const before = n.json();
    n.take('m');
    expect([n.undo(), n.redo()]).toEqual([false, false]);
    // Edited in the other note meanwhile.
    const edited = before.replace('moves!', 'moves! there');
    n.show(edited);
    expect(n.json()).toBe(edited);
    expect([n.undo(), n.redo()]).toEqual([false, false]);
    n.type('a', '?');
    expect(n.undo()).toBe(true);
    expect(n.json()).toBe(edited);
    expect(n.undo()).toBe(false);
  });

  test('out and back: a chip far from the block links to it where it is, and the note reads exactly as before', () => {
    const chip: JSONNode = { type: 'paragraph', attrs: { blockId: 'c' }, content: [{ type: 'relationLink', attrs: { relationId: 'r', targetId: 'A', targetBlockId: 'm', alias: null } }] };
    const n = note(doc(chip, p('a', 'one'), p('m', 'moves')));
    const before = n.json();
    n.take('m');
    expect(n.json()).toContain('"relationId":"r","targetId":"B","targetBlockId":"m"');
    n.show(before);
    expect(n.json()).toBe(before);
  });

  test('a change that moves nothing keeps the typing: a chip far from it is retargeted alone', () => {
    const chip: JSONNode = { type: 'paragraph', attrs: { blockId: 'c' }, content: [{ type: 'relationLink', attrs: { relationId: 'r', targetId: 'A', targetBlockId: null, alias: null } }] };
    const n = note(doc(chip, p('a', 'one'), p('m', 'last')));
    n.type('a', '!');
    n.change(n.json().replace('"targetId":"A"', '"targetId":"B"').replace('last', 'last!'));
    expect(n.json()).toContain('"targetId":"B"');
    n.undo();
    expect(n.text()).toBe('|one|last!');
  });

  test('other blocks: one gone or one more, never another text, a line emptied or an empty line of the editor’s own', () => {
    const json = (...nodes: JSONNode[]) => JSON.stringify({ type: 'doc', content: nodes });
    const line = (id: string, text = id): JSONNode => ({ type: 'paragraph', attrs: { blockId: id }, ...(text ? { content: [{ type: 'text', text }] } : {}) });
    const differs = (shown: string, stored: string) => blocksDiffer(schema.nodeFromJSON(JSON.parse(shown)), stored);
    const two = json(line('a'), line('m'));
    expect(differs(two, json(line('a', 'typed'), line('m', '')))).toBe(false);
    expect(differs(two, json(line('a')))).toBe(true);
    expect(differs(json(line('a')), two)).toBe(true);
    expect(differs(json(line('a'), line('end', '')), json(line('a')))).toBe(false);
    expect(differs(json(line('a')), json(line('a'), line('end', '')))).toBe(false);
    expect(differs(json(line('end', '')), '')).toBe(false);
    expect(differs(two, '')).toBe(true);
    // A list item counts, though its line is empty.
    const item: JSONNode = { type: 'bulletList', attrs: { blockId: 'l' }, content: [{ type: 'listItem', attrs: { blockId: 'i' }, content: [line('p', '')] }] };
    expect(differs(json(line('a'), item), json(line('a')))).toBe(true);
  });

  test('any change to any body is shown exactly', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const from = schema.nodeFromJSON(randomBody(seed, 2));
      const to = schema.nodeFromJSON(randomBody(seed % 3 ? seed + 1000 : seed, 2));
      const state = EditorState.create({ schema, doc: from });
      const tr = storedBodyTransaction(state, JSON.stringify(to.toJSON()));
      expect((tr ?? state).doc.eq(to)).toBe(true);
      expect(tr === null).toBe(from.eq(to));
    }
  });
});

describe('whose Ctrl+Z it is', () => {
  const step = {};

  test('the move’s right after it, and again once the typing after it is undone', () => {
    const n = note(doc(p('a', 'one'), p('m', 'moves')));
    n.type('a', 'x');
    n.take('m');
    n.mark(step);
    expect(n.isNext(step, 'undo')).toBe(true);
    expect(n.isNext({}, 'undo')).toBe(false);
    expect(n.isNext(null, 'undo')).toBe(false);
    // Typed at once, in the same place: an event of its own all the same.
    n.type('a', 'y');
    expect(n.isNext(step, 'undo')).toBe(false);
    n.undo();
    expect(n.text()).toBe('onex');
    expect(n.isNext(step, 'undo')).toBe(true);
  });

  test('redo: the move’s right after it is undone, not once something is typed', () => {
    const n = note(doc(p('a', 'one'), p('m', 'moves')));
    const before = n.json();
    n.take('m');
    n.mark(step);
    n.show(before);
    n.mark(step); // undone
    expect(n.isNext(step, 'redo')).toBe(true);
    n.type('a', 'new');
    expect(n.isNext(step, 'redo')).toBe(false);
    n.undo();
    expect(n.isNext(step, 'redo')).toBe(false); // the typing's redo comes first
  });

  test('two moves with typing between: each key its own, and the typing before the second is gone', () => {
    const [first, second] = [{}, {}];
    const n = note(doc(p('a', 'one'), p('m', 'two'), p('b', 'three')));
    const bodies = [n.json()];
    n.take('m');
    n.mark(first);
    n.type('b', '!', 10_000);
    bodies.push(n.json());
    n.take('b');
    n.mark(second);
    expect(n.isNext(second, 'undo')).toBe(true);
    expect(n.isNext(first, 'undo')).toBe(true); // the graph history offers the second first
    n.show(bodies[1]);
    n.mark(second);
    expect(n.isNext(first, 'undo')).toBe(true);
    n.show(bodies[0]);
    n.mark(first);
    expect(n.isNext(first, 'redo')).toBe(true);
    n.take('m');
    n.mark(first);
    expect(n.isNext(second, 'redo')).toBe(true);
    expect(n.undo()).toBe(false);
  });

  test('a step made before the history was emptied is next while nothing is typed, however much was before it', () => {
    const n = note(doc(p('a', ''), p('m', 'moves')));
    // More than the editor keeps, so it has let go of some; then the step, as an Inspector change is marked.
    for (let i = 0, at = 0; i < 150; i++) n.type('a', 'x', (at += 5000));
    expect(n.depth()).toBeLessThan(150);
    n.mark(step);
    n.type('a', 'z', 10_000_000);
    expect(n.isNext(step, 'undo')).toBe(false);
    n.take('m');
    expect(n.isNext(step, 'undo')).toBe(true);
    n.type('a', 'y');
    expect(n.isNext(step, 'undo')).toBe(false);
    n.undo();
    expect(n.isNext(step, 'undo')).toBe(true);
  });

  test('never the move’s by chance, after so much typing that the editor lets go of its oldest events', () => {
    const n = note(doc(p('a', ''), p('m', 'moves')));
    let at = 0;
    n.take('m');
    for (let i = 0; i < 110; i++) n.type('a', 'x', (at += 5000));
    n.mark(step);
    const depth = n.depth();
    let same = 0;
    for (let i = 0; i < 300; i++) {
      n.type('a', 'y', (at += 5000));
      if (n.depth() === depth) same++;
      expect(n.isNext(step, 'undo')).toBe(false);
    }
    expect(same).toBeGreaterThan(0); // the editor's count alone does repeat
  });
});

describe('open editors while a stored body changes', () => {
  const log: string[] = [];
  const fake = (entityId: string, extra: Partial<OpenEditor> = {}): OpenEditor => ({
    entityId,
    element: { contains: () => false } as unknown as HTMLElement,
    heldFocus: false,
    pause: () => {
      log.push(`pause ${entityId}`);
      return () => void log.push(`resume ${entityId}`);
    },
    flush: async () => void log.push(`flush ${entityId}`),
    show: (stored) => (log.push(`show ${entityId}: ${stored}`), false),
    startOver: () => void log.push(`start over ${entityId}`),
    mark: () => {},
    isNext: () => false,
    run: () => {},
    ...extra,
  });
  const store = { getEntity: async (id: string) => (id === 'gone' ? null : ({ content: `body of ${id}` } as Entity)) };
  const withEditors = async (editors: OpenEditor[], run: () => Promise<void>) => {
    log.length = 0;
    const close = editors.map(registerEditor);
    try {
      await run();
    } finally {
      close.forEach((c) => c());
    }
  };
  const fail = async () => {
    throw new Error('no');
  };

  test('each is held and saved before the change, and shows what is stored after it', async () => {
    await withEditors([fake('a'), fake('gone')], async () => {
      await changeBodies(store, async () => void log.push('change'));
      expect(log).toEqual(['pause a', 'pause gone', 'flush a', 'flush gone', 'change', 'show a: body of a', 'resume a', 'resume gone']);
    });
  });

  test('a save that fails stops the change; a change that fails shows nothing; the editors are let go either way', async () => {
    await withEditors([fake('a', { flush: fail })], async () => {
      await expect(changeBodies(store, async () => void log.push('change'))).rejects.toThrow('no');
      expect(log).toEqual(['pause a', 'resume a']);
    });
    await withEditors([fake('a')], async () => {
      await expect(changeBodies(store, fail)).rejects.toThrow('no');
      expect(log).toEqual(['pause a', 'flush a', 'resume a']);
    });
  });

  test('after a change that moved blocks every editor starts over, also one with nothing to show or that can’t be read', async () => {
    const reading = { getEntity: async (id: string) => (id === 'broken' ? Promise.reject(new Error('no')) : store.getEntity(id)) };
    const error = spyOn(console, 'error').mockImplementation(() => {});
    await withEditors([fake('a'), fake('gone'), fake('broken')], async () => {
      await changeBodies(reading, async () => void log.push('change'), { blocksMoved: true });
      const after = log.slice(log.indexOf('change') + 1).filter((l) => !l.startsWith('resume'));
      expect(after.sort()).toEqual(['show a: body of a', 'start over a', 'start over broken', 'start over gone']);
      // And only after it shows the stored body, or what it shows would be in its history.
      expect(log.indexOf('start over a')).toBeGreaterThan(log.indexOf('show a: body of a'));
      log.length = 0;
      await changeBodies(reading, async () => void log.push('change'));
      expect(log.filter((l) => l.startsWith('start over'))).toEqual([]);
    });
    error.mockRestore();
  });

  test('a body that holds other blocks than shown starts every editor over, once all show what is stored', async () => {
    const took = (id: string) => ({ show: () => (log.push(`show ${id}`), true) });
    await withEditors([fake('a'), fake('b', took('b'))], async () => {
      await changeBodies(store, async () => void log.push('change'));
      expect(log.filter((l) => /^(show|start)/.test(l))).toEqual(['show a: body of a', 'show b', 'start over a', 'start over b']);
    });
  });

  test('two changes never overlap', async () => {
    await withEditors([fake('a')], async () => {
      const change = async (n: number) => {
        log.push(`start ${n}`);
        await new Promise((r) => setTimeout(r, 5));
        log.push(`end ${n}`);
      };
      await Promise.all([1, 2].map((n) => changeBodies(store, () => change(n))));
      expect(log.filter((l) => /start|end/.test(l))).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
    });
  });

  test('a key belongs to the editor it is typed in, or to the one that is held and had the focus', () => {
    const body = {};
    const element = (isContentEditable: boolean) => ({ isContentEditable, ownerDocument: { body } }) as unknown as HTMLElement;
    const inA = element(true);
    const elsewhere = element(false);
    const a = fake('a', { element: { contains: (x: unknown) => x === inA } as unknown as HTMLElement });
    expect(editorOfKey(inA, [fake('b'), a])).toBe(a);
    expect(editorOfKey(elsewhere, [a])).toBeNull();
    expect(editorOfKey(null, [a])).toBeNull();
    const held = { ...a, heldFocus: true };
    expect(editorOfKey(null, [held])).toBe(held);
    expect(editorOfKey(elsewhere, [held])).toBeNull(); // a button, say
  });

  test('keys wait their turn, and one that fails does not stop the next', async () => {
    const queue = new TaskQueue();
    const done: number[] = [];
    void queue.run(async () => {
      await new Promise((r) => setTimeout(r, 5));
      done.push(1);
      throw new Error('no');
    });
    expect(queue.busy).toBe(true);
    await queue.run(async () => void done.push(2));
    expect([done, queue.busy]).toEqual([[1, 2], false]);
  });
});

describe('the undo step of a move', () => {
  test('puts the blocks back where they were, then where the undo found them, and waits for the move', async () => {
    const placeAfter = (id: string): BlockPlace => [{ type: 'doc', id: null, attrs: {}, before: [id], after: [] }];
    const calls: unknown[] = [];
    const left = [placeAfter('b1'), placeAfter('a2'), placeAfter('b1')];
    const store = {
      relocateBlocks: async (input: object) => {
        calls.push(input);
        return { place: left[calls.length - 1] };
      },
    };
    const { promise: moved, resolve: land } = Promise.withResolvers<MovedBlocks>();
    const step = blockMoveStep(store, { fromId: 'A', toId: 'B' }, moved, (write) => write());
    step.name('Beta');
    expect([step.label, step.what, step.ids]).toEqual(['Moved to “Beta”', 'the move to “Beta”', ['A', 'B']]);
    const undone = step.undo();
    await new Promise((r) => setTimeout(r, 1));
    expect(calls).toEqual([]);
    land({ blockIds: ['m'], place: placeAfter('a1') });
    await undone;
    await step.redo!();
    await step.undo();
    expect(calls).toEqual([
      { fromId: 'B', toId: 'A', blockIds: ['m'], place: placeAfter('a1') },
      { fromId: 'A', toId: 'B', blockIds: ['m'], place: placeAfter('b1') },
      { fromId: 'B', toId: 'A', blockIds: ['m'], place: placeAfter('a2') },
    ]);
  });
});
