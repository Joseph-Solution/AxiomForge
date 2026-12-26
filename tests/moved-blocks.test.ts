// Moving blocks between notes, and undo in the notes around it (docs/architecture/undo.md#moved-blocks,
// decision #133): whenever a block leaves a note or comes back, every open editor starts an empty undo history.
// Here: that rule, and the sequences in which replaying a history doubled, lost or re-imported blocks. Most
// tests use `sequence`, which checks every note and link after each undo, redo and toast, at the end and after
// a reload (not after each edit or move); the others say what they check. Each test opens its own notes.
// The Inspector and save-conflict tests run movedNotes.ts's copy of BlockEditor's wiring: F82 and F83 alone
// fail when the real one is broken.

import { describe, expect, test } from 'bun:test';
import { joinBackward } from '@tiptap/pm/commands';
import { extractChips } from '../src/core/tiptap';
import { findBlockById } from '../src/editor/blockActions';
import { setFolded } from '../src/editor/foldExt';
import { block, chip, comparable, lines, openNotes, p, type Command, type J, type World } from './movedNotes';

interface Run {
  w: World;
  /** Words that must be in the notes exactly once, from here on. */
  once: string[];
  /** Notes what is wrong now. */
  check(label: string): Promise<void>;
  undo(note: string, times?: number): Promise<void>;
  redo(note: string, times?: number): Promise<void>;
  /** The toast's Undo / Redo. */
  toast(command: Command): Promise<void>;
  wrong(what: string): void;
}

/** Runs `script`, then reloads, and expects that nothing was ever wrong. */
async function sequence(bodies: Record<string, J[]>, script: (run: Run) => Promise<void>): Promise<void> {
  const w = await openNotes(bodies);
  const wrong = new Set<string>();
  const run: Run = {
    w,
    once: [],
    wrong: (what) => void wrong.add(what),
    async check(label) {
      const all = w.ids.flatMap((id) => lines(w.body(id))).join('\n');
      for (const word of run.once) {
        const found = all.split(word).length - 1;
        if (found !== 1) wrong.add(`${label}: ${word} is there ${found} times`);
      }
      for (const fault of await w.faults()) wrong.add(`${label}: ${fault}`);
    },
    undo: (note, times) => press(note, 'undo', times),
    redo: (note, times) => press(note, 'redo', times),
    async toast(command) {
      const outcome = await w.graph(command);
      await run.check(`toast ${command} (${outcome})`);
    },
  };
  async function press(note: string, command: Command, times = 1) {
    for (let i = 1; i <= times; i++) {
      const did = await w.note(note).key(command);
      await run.check(`${command} ${i} in ${note} (${did})`);
    }
  }
  // A console warning from the app is a fault too.
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void (String(args[0]).includes('AxiomForge') ? wrong.add(`warning: ${String(args[0])}`) : warn(...args));
  try {
    await script(run);
    await run.check('at the end');
    const before = w.ids.map((id) => comparable(w.body(id)));
    await w.reload();
    await run.check('after a reload');
    expect(w.ids.map((id) => comparable(w.body(id)))).toEqual(before);
    expect([...wrong]).toEqual([]);
  } finally {
    console.warn = warn;
    await w.done();
  }
}

/** The line that moves in most of these: a word and a link. */
const moved = () => p('m', 'MOVED ', chip('r1', 'N1'));
const dest = () => p('dest', 'target');
const heading = (id: string, value: string): J => ({ type: 'heading', attrs: { blockId: id, level: 1 }, content: [{ type: 'text', text: value }] });
const nothingToUndo = (w: World, id: string) => [id, w.note(id).canUndo(), w.note(id).canRedo()];

describe('a block leaves a note or comes back: every open editor starts with nothing to undo', () => {
  test('after the move, after its undo and after its redo: the source, the destination and a note the move never touched', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()], C: [p('other')] }, async ({ w, once }) => {
      once.push('MOVED');
      const typeEverywhere = async () => {
        for (const [note, line] of [['A', 'one'], ['B', 'dest'], ['C', 'other']]) {
          await w.note(note).type(line, 'x');
          await w.note(note).type(line, 'y');
          await w.note(note).key('undo');
          expect([note, w.note(note).canUndo(), w.note(note).canRedo()]).toEqual([note, true, true]);
        }
      };
      const empty = () => expect(w.ids.map((id) => nothingToUndo(w, id))).toEqual(w.ids.map((id) => [id, false, false]));
      await typeEverywhere();
      await w.move('A', ['m'], 'B');
      empty();
      await typeEverywhere();
      await w.graph('undo');
      empty();
      await typeEverywhere();
      await w.graph('redo');
      empty();
    });
  });

  test('what was typed after the move is undone first, then the move, and nothing typed before it', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async ({ w, once, undo }) => {
      once.push('MOVED');
      await w.note('A').type('one', ' before');
      await w.move('A', ['m'], 'B');
      await w.note('A').type('three', ' after');
      await undo('A', 5);
      expect(lines(w.body('A'))).toEqual(['one:one before', 'm:MOVED [r1]', 'three:three']);
    });
  });

  test('an earlier move is next again once a later one is undone, and nothing typed between them', async () => {
    await sequence({ A: [p('a'), p('m', 'ONE'), p('n', 'TWO'), p('z')], B: [dest()] }, async ({ w, once, undo }) => {
      once.push('ONE', 'TWO');
      await w.move('A', ['m'], 'B');
      await w.note('A').type('a', ' between');
      await w.move('A', ['n'], 'B');
      await undo('A', 4);
      expect(lines(w.body('A'))).toEqual(['a:a between', 'm:ONE', 'n:TWO', 'z:z']);
    });
  });

  test('after a move, the second Ctrl+Z reaches an older Inspector change, past the typing in between', async () => {
    await sequence({ A: [p('one'), moved(), p('n', 'and ', chip('r2', 'N2'))], B: [dest()] }, async ({ w, once, check }) => {
      once.push('MOVED');
      const target = async () => (await w.store().getRelationRoles('r2')).find((r) => r.roleName === 'target')!.targetId;
      await w.note('A').type('one', ' before');
      await w.swap('r2', 'N3');
      await w.note('A').type('one', ' between');
      await w.move('A', ['m'], 'B');
      expect(await w.note('A').key('undo')).toBe('graph');
      expect(await w.note('A').key('undo')).toBe('graph');
      expect(await target()).toBe('N2');
      expect(await w.note('A').key('undo')).toBe('nothing');
      expect(lines(w.body('A'))[0]).toBe('one:one before between');
      await check('after the three keys');
    });
  });

  test('a redo that was waiting at the move is gone: it would bring back what a move makes wrong', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async (run) => {
      const { w } = run;
      await w.note('A').type('one', 'X');
      await w.note('A').change((editor) => editor.state.tr.insertText('Q', w.note('A').line('one').from, w.note('A').line('three').to - 1));
      await run.undo('A');
      run.once.push('MOVED');
      await w.move('A', ['m'], 'B');
      expect(w.note('A').canRedo()).toBe(false);
      await run.redo('A', 3);
      w.other();
      await run.redo('A', 3);
      await run.toast('undo');
      await run.toast('undo');
      await run.redo('A', 3);
    });
  });

  test('a save conflict: every open editor starts over, and what another had typed and not saved yet stays', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], C: [p('other')] }, async ({ w, check }) => {
      await w.note('A').type('one', 'X');
      const c = w.note('C');
      await c.type('other', 'Y');
      // Not saved yet when A's save finds the conflict.
      c.editor.view.dispatch(c.editor.state.tr.insertText('W', c.line('other').to));
      // To a note this window has not open.
      await w.moveElsewhere('A', 'm', 'N3');
      await w.note('A').type('three', 'Z');
      expect(w.conflicts).toHaveLength(1);
      expect(w.ids.map((id) => nothingToUndo(w, id))).toEqual(w.ids.map((id) => [id, false, false]));
      expect(lines(w.body('C'))).toEqual(['other:otherYW']);
      await check('after the conflict');
    });
  });

  test('a save conflict: a link deleted in another note’s editor is not brought back pointing where its block was', async () => {
    await sequence({ A: [p('one'), p('m', 'MOVED'), p('three')], C: [p('cite', 'cites ', chip('r1', 'A', 'm'))] }, async ({ w, check }) => {
      const c = w.note('C');
      await c.change((editor) => editor.state.tr.delete(c.line('cite').to - 1, c.line('cite').to));
      await w.moveElsewhere('A', 'm', 'N3');
      await w.note('A').type('three', 'Z');
      expect(w.conflicts).toHaveLength(1);
      expect(await c.key('undo')).toBe('nothing');
      await check('after Ctrl+Z in the other note');
      await w.reload();
      expect(extractChips((await w.store().getEntity('C'))!.content)).toEqual([]);
      expect((await w.store().getEntity('r1'))!.deletedAt).not.toBeNull();
      const target = (await w.store().getRelationRoles('r1')).find((r) => r.roleName === 'target')!;
      expect([target.targetId, target.targetBlockId]).toEqual(['N3', 'm']);
    });
  });

  test.each([
    ['swapped', 'the note'],
    ['removed', 'the note'],
    ['swapped', 'another note'],
    ['removed', 'another note'],
  ])('another window moved a block out, then a link is %s in the Inspector, its [[ ]] in %s: the block stays gone, whatever is undone', async (change, holder) => {
    const stay = p('s', 'STAY ', chip('r2', 'N2'));
    const inA = holder === 'the note';
    const w = await openNotes({ A: [moved(), p('one'), ...(inA ? [stay] : []), p('three')], C: [inA ? p('c') : stay] });
    try {
      const a = w.note('A');
      await a.drag('m', null);
      await w.moveElsewhere('A', 'm', 'N3');
      if (change === 'swapped') await w.swap('r2', 'N1');
      else await w.removeLink('r2');
      expect(w.ids.map((id) => nothingToUndo(w, id))).toEqual(w.ids.map((id) => [id, false, false]));
      // The Inspector's change is still Ctrl+Z's in the note that holds its [[ ]]; nothing else is.
      expect([await a.key('undo'), await a.key('undo')]).toEqual([inA ? 'graph' : 'nothing', 'nothing']);
      await w.reload();
      expect(lines(w.body('A')).join()).not.toContain('MOVED');
      expect(lines((await w.stored('N3')))).toEqual(['m:MOVED [r1]']);
      expect(await w.faults()).toEqual([]);
    } finally {
      await w.done();
    }
  });

  test('a change that alters no target and moves nothing keeps what was typed: links removed in the Inspector and back, also one alone on its line', async () => {
    await sequence({ A: [p('one'), p('m', 'see ', chip('r1', 'N1')), p('solo', chip('r2', 'N2'))], B: [dest()] }, async ({ w, undo }) => {
      const typed = () => expect([w.note('A').canUndo(), w.note('B').canUndo()]).toEqual([true, true]);
      await w.note('A').type('one', ' typed');
      await w.note('B').type('dest', ' typed');
      await w.removeLink('r1');
      await w.removeLink('r2');
      typed();
      for (const command of ['undo', 'undo', 'redo', 'redo'] as const) {
        expect(await w.graph(command)).toBe('done');
        typed();
      }
      await undo('A', 3);
      await undo('B');
      expect(lines(w.body('B'))).toEqual(['dest:target']);
    });
  });

  test('blocks this window made or took away itself are no reason to start over: a split, a join, a pasted block, a note deleted and restored', async () => {
    await sequence({ A: [p('one'), p('two'), p('m', 'see ', chip('r1', 'N1'))], B: [dest()] }, async ({ w }) => {
      const a = w.note('A');
      await w.note('B').type('dest', ' typed');
      a.cursor('one', 'middle');
      await a.change(({ state }) => state.tr.split(state.selection.from));
      a.cursor('two', 'start');
      await a.change((editor) => void joinBackward(editor.state, (tr) => editor.view.dispatch(tr)));
      await a.change(({ state, schema }) => state.tr.insert(state.doc.content.size, schema.nodeFromJSON(p('pasted'))));
      await w.store().deleteEntity('N2');
      await w.store().restoreEntity('N2');
      await w.removeLink('r1'); // reads the stored notes again
      expect([a.canUndo(), w.note('B').canUndo()]).toEqual([true, true]);
    });
  });

  test('an empty line only the editor has, after a move took the last line under a list, is no block that moved', async () => {
    const list = block('bulletList', 'l', block('listItem', 'li', p('i', 'see ', chip('r1', 'N1'))));
    await sequence({ A: [list, p('m', 'MOVED')], B: [dest()] }, async ({ w }) => {
      await w.move('A', ['m'], 'B');
      await w.note('B').type('dest', ' typed');
      await w.removeLink('r1');
      expect(w.note('B').canUndo()).toBe(true);
    });
  });

  test('a move the store refuses keeps what was typed: nothing left', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async ({ w, once, undo }) => {
      once.push('MOVED');
      await w.note('A').type('one', ' typed');
      await expect(w.move('A', ['m'], 'no-such-note')).rejects.toThrow();
      w.history.clear();
      expect(w.note('A').canUndo()).toBe(true);
      await undo('A');
      expect(lines(w.body('A'))).toEqual(['one:one', 'm:MOVED [r1]', 'three:three']);
    });
  });
});

// Decision #137: an editor's history can hold a [[ ]] as it was before its link's target changed.
describe('a link’s target changes: every open editor starts with nothing to undo', () => {
  const linked = () => p('m', 'see ', chip('r1', 'N1'));
  const target = async (w: World) => (await w.store().getRelationRoles('r1')).find((r) => r.roleName === 'target')!.targetId;
  const moveThreeUp = async (w: World) => {
    w.note('A').cursor('three');
    await w.note('A').press(-1);
  };

  test('a line moved past a [[ ]], the link swapped, a change elsewhere, Ctrl+Z in the note', async () => {
    await sequence({ A: [p('one'), linked(), p('three')] }, async (run) => {
      await moveThreeUp(run.w);
      await run.check('after the move');
      await run.w.swap('r1', 'N3');
      await run.check('after the swap');
      run.w.other();
      await run.undo('A');
    });
  });

  test('a swap undone from the toast after a line was moved: Ctrl+Z does not bring the [[ ]] back as swapped', async () => {
    await sequence({ A: [p('one'), linked(), p('three')] }, async (run) => {
      await run.w.swap('r1', 'N3');
      await run.check('after the swap');
      await moveThreeUp(run.w);
      await run.check('after the move');
      await run.toast('undo');
      await run.undo('A');
      expect(await target(run.w)).toBe('N1');
    });
  });

  test('a [[ ]] deleted before the swap, its link kept by a title: Ctrl+Z does not bring it back naming the old note', async () => {
    const w = await openNotes({ A: [p('one'), linked(), p('three')] });
    try {
      const a = w.note('A');
      // As expected here: the link stays, and nothing shows it.
      const noChip = ['link r1 without a [[ ]]'];
      await w.store().patchEntity('r1', { title: 'Kept' });
      await a.change(({ state }) => state.tr.delete(a.line('m').from - 1, a.line('m').to + 1));
      expect(await w.faults()).toEqual(noChip);
      await w.swap('r1', 'N3');
      expect(await w.faults()).toEqual(noChip);
      await a.key('undo');
      expect(await w.faults()).toEqual(noChip);
      await w.reload();
      expect(await w.faults()).toEqual(noChip);
      expect(await target(w)).toBe('N3');
    } finally {
      await w.done();
    }
  });

  test('the swap is still undone and redone, and each empties every open editor; a refused one does not', async () => {
    await sequence({ A: [p('one'), linked()], C: [p('other')] }, async ({ w, toast }) => {
      const typeBoth = async () => {
        await w.note('A').type('one', 'x');
        await w.note('C').type('other', 'y');
      };
      const emptied = () => expect(w.ids.map((id) => nothingToUndo(w, id))).toEqual(w.ids.map((id) => [id, false, false]));
      await typeBoth();
      await w.swap('r1', 'N3');
      emptied();
      await typeBoth();
      await toast('undo');
      expect(await target(w)).toBe('N1');
      emptied();
      await typeBoth();
      await toast('redo');
      expect(await target(w)).toBe('N3');
      emptied();
      // In the note the keys still reach it.
      expect(await w.note('A').key('undo')).toBe('graph');
      expect(await target(w)).toBe('N1');
      expect(await w.note('A').key('redo')).toBe('graph');
      expect(await target(w)).toBe('N3');
      await typeBoth();
      await w.store().deleteEntity('N2');
      await expect(w.swap('r1', 'N2')).rejects.toThrow();
      expect([w.note('A').canUndo(), w.note('C').canUndo()]).toEqual([true, true]);
      await w.store().restoreEntity('N2');
    });
  });
});

describe('no block lost, doubled or in two notes, and no link changed', () => {
  test.each(['start', 'middle', 'end'] as const)('the reported sequence: move a line out, Alt+Shift+↑ on the line below (cursor at its %s), Undo, Ctrl+Z, redo', async (where) => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async (run) => {
      await run.w.note('A').type('one', 'X');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      run.w.note('A').cursor('three', where);
      await run.w.note('A').press(-1);
      await run.toast('undo');
      await run.undo('A', 3);
      await run.redo('A', 3);
    });
  });

  test('move a line by the keys, move it out, another change elsewhere, Ctrl+Z in the note', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async (run) => {
      run.w.note('A').cursor('m');
      await run.w.note('A').press(-1);
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      run.w.other();
      await run.undo('A', 3);
      await run.redo('A', 3);
    });
  });

  test('move out, join two lines with Backspace, undo that, move a line by the keys, Undo, Ctrl+Z', async () => {
    await sequence({ A: [p('one'), p('two'), moved(), p('three')], B: [dest()] }, async (run) => {
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      const a = run.w.note('A');
      a.cursor('three', 'start');
      await a.change((editor) => void joinBackward(editor.state, (tr) => editor.view.dispatch(tr)));
      await run.undo('A');
      a.cursor('two');
      await a.press(-1);
      await run.toast('undo');
      await run.undo('A', 3);
      await run.redo('A', 3);
    });
  });

  test('type further down, move a line out, move two lines across its place, Undo, Ctrl+Z', async () => {
    await sequence({ A: [p('a'), p('b'), moved(), p('c'), p('d')], B: [dest()] }, async (run) => {
      await run.w.note('A').type('d', '1');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      run.w.note('A').select(['b', 0], ['c', 1]);
      await run.w.note('A').press(1);
      await run.toast('undo');
      await run.undo('A', 4);
      await run.redo('A', 4);
    });
  });

  test('a folded section moved across the place', async () => {
    await sequence({ A: [heading('h1', 'H1'), p('x'), moved(), p('w'), heading('h2', 'H2'), p('y')], B: [dest()] }, async (run) => {
      const a = run.w.note('A');
      await a.type('y', '1');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      setFolded(a.editor.view, 'h1', true);
      a.cursor('h1');
      await a.press(1);
      await run.toast('undo');
      await run.undo('A', 4);
      await run.redo('A', 4);
    });
  });

  test('text selected across the place and typed over', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async (run) => {
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      const a = run.w.note('A');
      await a.change((editor) => editor.state.tr.insertText('Z', a.line('one').from + 1, a.line('three').to - 1));
      await run.toast('undo');
      await run.undo('A', 3);
      await run.redo('A', 3);
    });
  });

  test('a line dragged across the place', async () => {
    await sequence({ A: [p('one'), moved(), p('three'), p('four')], B: [dest()] }, async (run) => {
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      await run.w.note('A').drag('one', 'four');
      await run.toast('undo');
      await run.undo('A', 3);
      await run.redo('A', 3);
    });
  });

  test('several blocks moved as one, lines moved across, undone and redone', async () => {
    await sequence({ A: [p('a'), p('b'), moved(), p('n', 'ALSO'), p('c'), p('d')], B: [dest()] }, async (run) => {
      await run.w.note('A').type('d', '1');
      run.once.push('MOVED', 'ALSO');
      await run.w.move('A', ['m', 'n'], 'B');
      run.w.note('A').select(['b', 0], ['c', 1]);
      await run.w.note('A').press(1);
      await run.toast('undo');
      await run.undo('A', 3);
      await run.redo('A', 3);
      await run.toast('redo');
      await run.toast('undo');
    });
  });

  test('a list item moved out, its neighbours moved around its place', async () => {
    const list = block('bulletList', 'l', block('listItem', 'i1', p('p1')), block('listItem', 'i2', moved()), block('listItem', 'i3', p('p3')));
    await sequence({ A: [list, p('after')], B: [dest()] }, async (run) => {
      run.once.push('MOVED');
      await run.w.move('A', ['i2'], 'B');
      run.w.note('A').cursor('p3');
      await run.w.note('A').press(-1);
      await run.toast('undo');
      await run.undo('A', 3);
      await run.redo('A', 3);
    });
  });

  test('two blocks moved out one at a time, both undone', async () => {
    await sequence({ A: [p('a'), moved(), p('b'), p('n', 'ALSO'), p('c')], B: [dest()] }, async (run) => {
      await run.w.note('A').type('a', '1');
      run.once.push('MOVED', 'ALSO');
      await run.w.move('A', ['m'], 'B');
      await run.w.move('A', ['n'], 'B');
      run.w.note('A').cursor('c');
      await run.w.note('A').press(-1);
      await run.toast('undo');
      await run.undo('A', 2);
      await run.toast('undo');
      await run.undo('A', 3);
      await run.redo('A', 4);
    });
  });

  test('moved out, back by Undo, out again by Redo, lines moved, back again', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async (run) => {
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      await run.toast('undo');
      await run.toast('redo');
      run.w.note('A').cursor('three');
      await run.w.note('A').press(-1);
      await run.toast('undo');
      await run.undo('A', 3);
      await run.redo('A', 3);
    });
  });

  test('a key move undone, the line moved out, then redo while it is away', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async (run) => {
      run.w.note('A').cursor('m');
      await run.w.note('A').press(1);
      await run.undo('A');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      await run.redo('A', 3);
      run.w.other();
      await run.undo('A', 3);
    });
  });

  test('dragged within the note, moved out, undo and redo in both notes while it is away', async () => {
    await sequence({ A: [p('one'), moved(), p('three'), p('four')], B: [dest()] }, async (run) => {
      await run.w.note('A').drag('m', 'four');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      run.w.other();
      await run.undo('A', 3);
      await run.undo('B', 3);
      await run.redo('B', 3);
    });
  });

  test('typed in the other note and undone there while the block is there, then back', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async (run) => {
      await run.w.note('B').type('dest', ' old');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      run.w.other();
      await run.w.note('B').type('m', ' more');
      await run.undo('B', 4);
      await run.redo('B', 4);
      await run.toast('undo');
      await run.toast('undo');
      await run.undo('A', 2);
      await run.undo('B', 2);
    });
  });

  test('the only block of a note moved out, typed in the empty line it leaves, undone', async () => {
    await sequence({ A: [moved()], B: [dest()] }, async (run) => {
      await run.w.note('A').type('m', 'X');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      await run.w.note('A').change((editor) => editor.state.tr.insertText('NEW', 1));
      await run.toast('undo');
      await run.undo('A', 3);
      await run.redo('A', 3);
      await run.toast('redo');
      await run.toast('undo');
    });
  });

  test('three blocks out, typed on both sides, back and out again', async () => {
    await sequence({ A: [p('a'), moved(), p('n', 'ALSO'), p('o', 'THIRD'), p('z')], B: [dest()] }, async (run) => {
      await run.w.note('A').type('a', 'X');
      run.once.push('MOVED', 'ALSO', 'THIRD');
      await run.w.move('A', ['m', 'n', 'o'], 'B');
      await run.w.note('B').type('n', ' more');
      await run.w.note('A').type('z', ' own');
      await run.undo('A', 3);
      await run.undo('B', 3);
      await run.toast('undo');
      await run.toast('undo');
      await run.undo('A', 3);
      await run.undo('B', 3);
      await run.toast('redo');
      await run.redo('A', 3);
      await run.redo('B', 3);
    });
  });

  test('the block moved back from the other note, then both moves undone', async () => {
    await sequence({ A: [p('one'), moved(), p('three')], B: [dest()] }, async (run) => {
      await run.w.note('A').type('one', 'X');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      await run.w.note('B').type('dest', 'Y');
      await run.w.move('B', ['m'], 'A');
      await run.undo('A', 3);
      await run.undo('B', 3);
      await run.toast('undo');
      await run.toast('undo');
      await run.redo('A', 3);
      await run.redo('B', 3);
    });
  });

  test('links to the moved line, in this note and in a third one, through undo and redo', async () => {
    const bodies = { A: [p('link', 'see ', chip('r3', 'A', 'm')), moved(), p('three')], B: [dest()], C: [p('cite', 'cites ', chip('r4', 'A', 'm'))] };
    await sequence(bodies, async (run) => {
      await run.w.note('A').type('link', 'X');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      run.w.note('A').cursor('three');
      await run.w.note('A').press(-1);
      await run.toast('undo');
      await run.undo('A', 3);
      await run.undo('C', 3);
      await run.toast('redo');
      await run.undo('A', 3);
      await run.undo('C', 3);
      await run.toast('undo');
    });
  });

  test('out and back again: the stored notes read exactly as before, with the same link rows and their hosts', async () => {
    const bodies = { A: [p('link', 'see ', chip('r3', 'A', 'm')), moved(), p('three')], B: [dest()], C: [p('cite', 'cites ', chip('r4', 'A', 'm'))] };
    const w = await openNotes(bodies);
    try {
      const read = async () => {
        const { entities, roles } = await w.store().exportGraph();
        const links = ['r1', 'r3', 'r4'];
        return {
          notes: w.ids.map((id) => entities.find((e) => e.id === id)!.content),
          hosts: links.map((id) => (entities.find((e) => e.id === id) as { hostId?: string }).hostId),
          roles: roles.filter((r) => links.includes(r.relationId)).sort((x, y) => (x.id < y.id ? -1 : 1)),
        };
      };
      const before = await read();
      expect(before.hosts).toEqual(['A', 'A', 'C']);
      await w.move('A', ['m'], 'B');
      expect((await read()).hosts).toEqual(['B', 'A', 'C']);
      await w.graph('undo');
      expect(await read()).toEqual(before);
    } finally {
      await w.done();
    }
  });

  test('a link to the moved line, deleted in a third note before the move: Ctrl+Z there brings back no wrong link', async () => {
    await sequence({ A: [p('one'), p('m', 'MOVED'), p('three')], B: [dest()], C: [p('cite', 'cites ', chip('r1', 'A', 'm'))] }, async (run) => {
      const c = run.w.note('C');
      await c.change((editor) => editor.state.tr.delete(c.line('cite').to - 1, c.line('cite').to));
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      await run.undo('C', 2);
    });
  });

  test.each([
    ['a drag of the first line', ['m', 'one', 'three']],
    ['a drag of a middle line', ['one', 'm', 'three']],
  ])('another window moved the block out after %s; this editor types (conflict), then Ctrl+Z and redo', async (_, order) => {
    await sequence({ A: order.map((id) => (id === 'm' ? moved() : p(id))), B: [dest()] }, async (run) => {
      const { w } = run;
      await w.note('A').drag('m', null);
      await w.moveElsewhere('A', 'm', 'B');
      // This window's editor of B was opened before the other window's write, and shows none of it until the reload.
      await w.note('A').type('one', 'X');
      expect(w.conflicts).toHaveLength(1);
      const stored = async () => (await Promise.all(['A', 'B'].map(async (id) => lines(await w.stored(id)).join()))).join();
      for (const command of ['undo', 'redo', 'undo'] as const) {
        for (let i = 0; i < 4; i++) await w.note('A').key(command);
        expect((await stored()).split('MOVED').length - 1).toBe(1);
      }
      // The editor of B still shows what it read: a reload shows what is saved.
      await w.reload();
    });
  });

  test('a link removed in the Inspector, typing, another block moved out, then Ctrl+Z and redo', async () => {
    await sequence({ A: [p('one'), p('link', 'see ', chip('r1', 'N1')), p('m', 'MOVED'), p('three')], B: [dest()] }, async (run) => {
      await run.w.removeLink('r1');
      await run.w.note('A').type('one', 'X');
      run.once.push('MOVED');
      await run.w.move('A', ['m'], 'B');
      await run.undo('A', 4);
      await run.redo('A', 4);
    });
  });

  test('a link removed or swapped in the Inspector in the block that then moves out', async () => {
    await sequence({ A: [p('one'), moved(), p('n', 'ALSO ', chip('r2', 'N2')), p('three')], B: [dest()] }, async (run) => {
      await run.w.removeLink('r1');
      await run.w.swap('r2', 'N3');
      run.once.push('MOVED', 'ALSO');
      await run.w.move('A', ['m', 'n'], 'B');
      await run.undo('A', 4);
      await run.undo('B', 2);
      await run.redo('A', 4);
    });
  });
});

describe('what was added to the block in the other note comes back with it', () => {
  /** The block as the other note holds it is the block the undo of the move gives back, whatever is undone after. */
  async function back(body: J, id: string, edit: (run: Run) => Promise<void>, added: string[], options: { swapped?: boolean; before?: (run: Run) => Promise<void> } = {}) {
    await sequence({ A: [p('one'), body, p('three')], B: [dest()] }, async (run) => {
      const { w } = run;
      await options.before?.(run);
      if (options.swapped) {
        w.note('A').cursor(id);
        await w.note('A').press(1);
      }
      await w.move('A', [id], 'B');
      await edit(run);
      await w.save();
      const held = JSON.stringify(findBlockById(w.note('B').editor.state.doc, id)!.node.toJSON());
      run.once.push(...added);
      const same = (label: string) => {
        const now = findBlockById(w.note('A').editor.state.doc, id) ?? findBlockById(w.note('B').editor.state.doc, id);
        if (JSON.stringify(now?.node.toJSON()) !== held) run.wrong(`${label}: the block is not as the other note had it: ${JSON.stringify(now?.node.toJSON())}`);
      };
      await run.toast('undo');
      expect(findBlockById(w.note('A').editor.state.doc, id)).not.toBeNull();
      same('after the toast’s Undo');
      await run.undo('A', 3);
      same('after Ctrl+Z');
      await run.undo('B', 3);
      await run.redo('A', 3);
      same('after Ctrl+Shift+Z');
      await run.toast('redo');
      await run.toast('undo');
      same('after Redo and Undo');
    });
  }
  const typed = (value: string) => (run: Run) => run.w.note('B').type('m', value);
  const insert = (parent: string, node: J) => (run: Run) =>
    run.w.note('B').change((editor) => {
      const hit = findBlockById(editor.state.doc, parent)!;
      return editor.state.tr.insert(hit.pos + hit.node.nodeSize - 1, editor.schema.nodeFromJSON(node));
    });

  test('text typed in the block', () => back(moved(), 'm', typed(' TYPED'), ['MOVED', 'TYPED']));

  test('a new list under the moved item', () =>
    back(block('bulletList', 'l', block('listItem', 'i', moved())), 'i', insert('i', block('bulletList', 'sub', block('listItem', 'si', p('sp', 'CHILD')))), ['MOVED', 'CHILD']));

  test('a second line in the moved quote', () => back(block('blockquote', 'q', moved()), 'q', insert('q', p('second', 'SECOND')), ['MOVED', 'SECOND']));

  test('the moved task ticked', () => {
    const list = block('taskList', 'tl', { type: 'taskItem', attrs: { blockId: 'task', checked: false }, content: [moved()] });
    const tick = (run: Run) =>
      run.w.note('B').change((editor) => editor.state.tr.setNodeAttribute(findBlockById(editor.state.doc, 'task')!.pos, 'checked', true));
    return back(list, 'task', tick, ['MOVED']);
  });

  test('its link replaced by another', () =>
    back(
      moved(),
      'm',
      (run) =>
        run.w.note('B').change((editor) => {
          const end = run.w.note('B').line('m').to;
          return editor.state.tr.replaceWith(end - 1, end, editor.schema.nodeFromJSON(chip('r2', 'N2')));
        }),
      ['MOVED'],
    ));

  test('text appended, after a key move put the block where the undo must cross', () => back(p('m', 'two'), 'm', typed(' WRITTEN'), ['WRITTEN'], { swapped: true }));

  test('text made bold, after a key move', () =>
    back(
      p('m', 'two'),
      'm',
      (run) =>
        run.w.note('B').change((editor) => {
          const { from, to } = run.w.note('B').line('m');
          return editor.state.tr.addMark(from, to, editor.schema.marks.bold.create());
        }),
      ['two'],
      { swapped: true },
    ));

  test('text inside a run typed before the move, after a key move', () =>
    back(
      p('m', 'two'),
      'm',
      (run) => run.w.note('B').change((editor) => editor.state.tr.insertText('INSIDE ', run.w.note('B').line('m').from + 3)),
      ['INSIDE'],
      { swapped: true, before: (run) => run.w.note('A').type('m', 'abcdef') },
    ));
});
