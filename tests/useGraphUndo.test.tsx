// Ctrl+Z, Ctrl+Shift+Z and the toast's buttons as the app takes them (src/app/useGraphUndo.ts): the real
// key listener, history and note timelines. React's hooks, the window and the elements are stood in for,
// and put back afterwards. In the running app: flow F91.

import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { history as typingHistory, closeHistory, redo, undo } from '@tiptap/pm/history';
import { Schema } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import * as react from 'react';
import { NoteTimeline } from '../src/editor/noteTimeline';
import { registerEditor, type OpenEditor } from '../src/editor/openEditors';
import type { useGraphUndo as UseGraphUndo } from '../src/app/useGraphUndo';
import { StateChangedError } from '../src/store/interface';
import { CANCEL_DRAG } from '../src/ui/cancelDrag';
import type { UndoStep } from '../src/ui/undoHistory';

type Command = 'undo' | 'redo';

const real = { react: { ...react } };
const globals = globalThis as Record<string, unknown>;
const before = { window: globals.window, HTMLElement: globals.HTMLElement };

class Element {
  tagName = 'DIV';
  isContentEditable = false;
  ownerDocument: { body: Element } = { body: this };
  contains(other: unknown) {
    return other === this;
  }
  closest() {
    return null;
  }
}

/** The hook, under a name the linter does not take for one: it is called outside a component here. */
let graphUndo: typeof UseGraphUndo;
const cleanups: (() => void)[] = [];

beforeAll(async () => {
  globals.window = new EventTarget();
  globals.HTMLElement = Element;
  mock.module('react', () => ({
    ...real.react,
    useState: (value: unknown) => [typeof value === 'function' ? value() : value, () => {}],
    useCallback: (callback: unknown) => callback,
    useEffect: (effect: () => () => void) => void cleanups.push(effect()),
  }));
  ({ useGraphUndo: graphUndo } = await import('../src/app/useGraphUndo'));
});

afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

afterAll(() => {
  mock.module('react', () => real.react);
  Object.assign(globals, before);
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function world() {
  const log: string[] = [];
  const step = (name: string, extra: Partial<UndoStep> = {}): UndoStep => ({
    label: name,
    what: name,
    ids: [name],
    undo: async () => void log.push(`undo ${name}`),
    redo: async () => void log.push(`redo ${name}`),
    ...extra,
  });
  return { log, step };
}

/** The hook. With `slow`, each save of what is pending ends only when the test says so. */
function mount({ slow = false } = {}) {
  const waiting: ((ok: boolean) => void)[] = [];
  const said: string[] = [];
  const hook = graphUndo({
    pendingSaved: () => (slow ? new Promise<boolean>((resolve) => void waiting.push(resolve)) : Promise.resolve(true)),
    selectedIdRef: { current: null },
    clearSelected: () => {},
    refresh: async () => {},
    reportError: (error) => void said.push(String(error)),
    showToast: ({ message }) => void said.push(message),
  });
  return {
    ...hook,
    said,
    /** Ends the saves asked for so far, in order: the nth as `ok[n]` says, else it works. */
    async save(...ok: boolean[]) {
      waiting.splice(0).forEach((resolve, i) => resolve(ok[i] ?? true));
      await settle();
    },
  };
}

const page = new Element();

/** Ctrl+Z or Ctrl+Shift+Z on `target`; `repeat` as a key held down sends it again. */
function press(command: Command, { repeat = false, target = page, isComposing = false } = {}) {
  const event = new Event('keydown', { cancelable: true });
  const values = { key: 'z', code: 'KeyZ', ctrlKey: true, metaKey: false, altKey: false, shiftKey: command === 'redo', isComposing, repeat, target };
  Object.defineProperties(event, Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { value }])));
  (globals.window as EventTarget).dispatchEvent(event);
  return event;
}

const schema = new Schema({ nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {} } });

/** An open editor of the note `n`, on the real typing history and NoteTimeline. */
function note() {
  let state = EditorState.create({ doc: schema.node('doc', null, [schema.node('paragraph')]), plugins: [typingHistory()] });
  const timeline = new NoteTimeline(state);
  const dispatch = (tr: Transaction) => {
    state = state.apply(tr);
    timeline.applied(tr, state);
  };
  const element = new Element();
  element.isContentEditable = true;
  const editor: OpenEditor = {
    entityId: 'n',
    element: element as unknown as HTMLElement,
    pause: () => () => {},
    heldFocus: false,
    flush: async () => {},
    show: () => false,
    startOver: () => dispatch(timeline.startOver(state)),
    mark: (step) => timeline.mark(step, state),
    isNext: (step, command) => timeline.isNext(step, command, state),
    run: (command) => void (command === 'undo' ? undo : redo)(state, dispatch),
  };
  cleanups.push(registerEditor(editor));
  return {
    editor,
    /** An undo step of its own. */
    type: (text: string) => dispatch(closeHistory(state.tr).insertText(text)),
    text: () => state.doc.textContent,
    /** A key in the note: the app's listener first, then the editor's own unless that took it. */
    press(command: Command, { repeat = false } = {}) {
      if (!press(command, { repeat, target: element }).defaultPrevented) editor.run(command);
    },
  };
}

describe('a key or a toast button, outside a note', () => {
  test('a step that arrives while what is pending is saved: nothing is undone', async () => {
    const { log, step } = world();
    const app = mount({ slow: true });
    app.history.record(step('a'));
    press('undo');
    app.history.record(step('b'));
    await app.save();
    expect(log).toEqual([]);
    expect(app.said).toEqual([]); // the save's own message is what is seen when it fails; nothing is added
  });

  test('what is pending can’t be saved: nothing is undone, also not by a key behind it whose own save works', async () => {
    const { log, step } = world();
    const app = mount({ slow: true });
    app.history.record(step('a'));
    app.history.record(step('b'));
    press('undo');
    press('undo');
    await app.save(false, true);
    expect(log).toEqual([]);
    press('undo');
    await app.save();
    expect(log).toEqual(['undo b']);
  });

  test('a key held over slow saves walks back step by step', async () => {
    const { log, step } = world();
    const app = mount({ slow: true });
    for (const name of ['a', 'b', 'c']) app.history.record(step(name));
    press('undo');
    press('undo', { repeat: true });
    press('undo', { repeat: true });
    await app.save();
    expect(log).toEqual(['undo c', 'undo b', 'undo a']);
    expect(app.said).toEqual(['Undone: c', 'Undone: b', 'Undone: a']);
  });

  test('a key that calls a drag off undoes and redoes nothing, also as it repeats; the next press works', async () => {
    const { log, step } = world();
    const app = mount();
    app.history.record(step('a'));
    let held = true;
    const holder = (event: Event) => {
      if (held) event.preventDefault();
      held = false;
    };
    const window = globals.window as EventTarget;
    window.addEventListener(CANCEL_DRAG, holder);
    const field = new Element();
    field.tagName = 'INPUT';
    press('undo');
    press('undo', { repeat: true }); // the drag is over, the key still held
    expect(press('undo', { repeat: true, target: field }).defaultPrevented).toBe(true); // nor the field's own undo
    await settle();
    expect(log).toEqual([]);
    expect(press('undo', { target: field }).defaultPrevented).toBe(false); // pressed anew: the field's
    press('undo');
    await settle();
    expect(log).toEqual(['undo a']);
    window.removeEventListener(CANCEL_DRAG, holder);
  });

  test('an undo asked for before a drag and waiting for a save runs, also when a key then calls the drag off', async () => {
    const { log, step } = world();
    const app = mount({ slow: true });
    app.history.record(step('a'));
    app.history.record(step('b'));
    press('undo');
    const holder = (event: Event) => event.preventDefault();
    const window = globals.window as EventTarget;
    window.addEventListener(CANCEL_DRAG, holder);
    press('undo');
    window.removeEventListener(CANCEL_DRAG, holder);
    await app.save();
    expect(log).toEqual(['undo b']);
  });

  test('a toast button clicked twice takes its own step only', async () => {
    const { log, step } = world();
    const app = mount({ slow: true });
    app.history.record(step('a'));
    const b = step('b');
    app.history.record(b);
    app.stepInOrder('undo', b);
    app.stepInOrder('undo', b);
    await app.save();
    expect(log).toEqual(['undo b']);
    press('undo'); // two can be redone now, a first
    await app.save();
    const a = app.history.nextRedo()!;
    app.stepInOrder('redo', a);
    app.stepInOrder('redo', a);
    await app.save();
    expect(log).toEqual(['undo b', 'undo a', 'redo a']);
  });

  test('a hold that began in a text field goes on once the focus has moved, as any hold does', async () => {
    const { log, step } = world();
    const app = mount();
    app.history.record(step('a'));
    const field = new Element();
    field.tagName = 'INPUT';
    expect(press('undo', { target: field }).defaultPrevented).toBe(false);
    press('undo', { repeat: true });
    await settle();
    expect(log).toEqual(['undo a']);
  });

  test('a held key, and the step’s own write fails: nothing, before or after, until pressed anew', async () => {
    const { log, step } = world();
    const app = mount();
    app.history.record(step('z'));
    app.history.record(step('a'));
    const write = deferred();
    app.history.record(step('b'), write.promise);
    press('undo');
    press('undo', { repeat: true });
    write.reject(new Error('disk full'));
    await settle();
    press('undo', { repeat: true });
    await settle();
    expect(log).toEqual([]);
    press('undo');
    press('undo', { repeat: true });
    await settle();
    expect(log).toEqual(['undo a', 'undo z']);
  });

  test('a toast button clicked while a dead key is still held does not bring the key back', async () => {
    const { log, step } = world();
    const app = mount();
    app.history.record(step('z'));
    const a = step('a');
    app.history.record(a);
    const write = deferred();
    app.history.record(step('b'), write.promise);
    press('undo');
    write.reject(new Error('disk full'));
    await settle();
    app.stepInOrder('undo', a);
    await settle();
    press('undo', { repeat: true });
    await settle();
    expect(log).toEqual(['undo a']);
  });

  test('a held key, and an undo is refused or throws: the rest of the hold does nothing', async () => {
    for (const error of [new StateChangedError(['b']), new Error('database is locked')]) {
      const { log, step } = world();
      const app = mount();
      app.history.record(step('a'));
      app.history.record(step('b', { undo: () => Promise.reject(error) }));
      press('undo');
      press('undo', { repeat: true });
      await settle();
      press('undo', { repeat: true });
      await settle();
      expect(log).toEqual([]);
      expect(app.said).toHaveLength(1);
      cleanups.splice(0).forEach((cleanup) => cleanup());
    }
  });

  test('a held key, and a step arrives: the rest of the hold does nothing', async () => {
    const { log, step } = world();
    const app = mount();
    app.history.record(step('a'));
    app.history.record(step('b'));
    press('undo');
    await settle();
    app.history.record(step('c'));
    press('undo', { repeat: true });
    await settle();
    expect(log).toEqual(['undo b']);
    press('undo');
    await settle();
    expect(log).toEqual(['undo b', 'undo c']);
  });

  test('a step goes away while a key waits: dropped; a key pressed after it takes the step then on top', async () => {
    const goneBy = [(app: ReturnType<typeof mount>) => app.history.forget(['b']), (_: unknown, write: ReturnType<typeof deferred<void>>) => write.reject(new Error('disk full'))];
    for (const [i, gone] of goneBy.entries()) {
      const { log, step } = world();
      const app = mount({ slow: true });
      app.history.record(step('a'));
      const write = deferred();
      app.history.record(step('b'), i ? write.promise : undefined);
      press('undo'); // b's
      gone(app, write);
      await settle();
      press('undo'); // a's
      await app.save();
      expect(log).toEqual(['undo a']);
      cleanups.splice(0).forEach((cleanup) => cleanup());
    }
  });
});

describe('a key in a note', () => {
  test('asked for a change in the note that then fails: neither an older change nor the typing is undone', async () => {
    for (const inNotes of [['n', 'other'], []] /* a move; a removal, which names no note until written */) {
      const { log, step } = world();
      const app = mount();
      const n = note();
      n.type('typed');
      app.offerUndo(step('older', { inNotes: ['n'] }), Promise.resolve());
      await settle();
      const write = deferred();
      app.offerUndo(step('newer', { inNotes }), write.promise);
      n.press('undo');
      n.press('undo', { repeat: true });
      write.reject(new Error('disk full'));
      await settle();
      n.press('undo', { repeat: true }); // still held: not the editor's either
      await settle();
      expect(log).toEqual([]);
      expect(n.text()).toBe('typed');
      n.press('undo'); // pressed anew: the older change, the newest now
      await settle();
      expect(log).toEqual(['undo older']);
      cleanups.splice(0).forEach((cleanup) => cleanup());
    }
  });

  test('held when a move fails: the rest of the hold leaves the typing, a new press undoes it', async () => {
    const { step } = world();
    const app = mount();
    const n = note();
    n.type('one');
    n.type('two');
    const write = deferred();
    app.offerUndo(step('move', { inNotes: ['n', 'other'] }), write.promise);
    n.press('undo');
    write.reject(new Error('disk full'));
    await settle();
    n.press('undo', { repeat: true });
    await settle();
    expect(n.text()).toBe('onetwo');
    n.press('undo');
    n.press('undo', { repeat: true });
    await settle();
    expect(n.text()).toBe('');
  });

  test('a hold whose first press went to the input method: the typing’s key still works', async () => {
    const app = mount();
    const n = note();
    n.type('typed');
    app.history.record(world().step('elsewhere')); // since any press the history has seen
    press('undo', { target: n.editor.element as unknown as Element, isComposing: true });
    n.press('undo', { repeat: true });
    await settle();
    expect(n.text()).toBe('');
  });

  test('a restored backup while a key waits: the typing stays', async () => {
    const app = mount();
    const n = note();
    n.type('typed');
    const write = deferred();
    app.offerUndo(world().step('moved', { inNotes: ['n'] }), write.promise);
    n.press('undo');
    app.history.clear();
    write.resolve();
    await settle();
    expect(n.text()).toBe('typed');
  });

  test('a change that arrives meanwhile: nothing is undone, in the graph or in the typing', async () => {
    const { log, step } = world();
    const app = mount();
    const n = note();
    n.type('typed');
    app.offerUndo(step('moved', { inNotes: ['n'] }), Promise.resolve());
    await settle();
    n.press('undo');
    app.history.record(step('newer'));
    await settle();
    expect(log).toEqual([]);
    expect(n.text()).toBe('typed');
  });

  // Dropped on purpose: the history does not ask whose key a failure was. Pressed again, it works.
  test('an unrelated undo that fails meanwhile drops a key meant for the typing too', async () => {
    const { step } = world();
    const app = mount();
    const n = note();
    n.type('typed');
    app.history.record(step('elsewhere', { inNotes: ['other'], undo: () => Promise.reject(new StateChangedError(['other'])) }));
    press('undo'); // outside the note
    n.press('undo'); // waits behind it
    await settle();
    expect(n.text()).toBe('typed');
    n.press('undo');
    expect(n.text()).toBe('');
  });

  test('an editor that throws leaves nothing behind: the next key works', async () => {
    const { log, step } = world();
    const app = mount();
    const n = note();
    app.offerUndo(step('moved', { inNotes: ['n'] }), Promise.resolve());
    await settle();
    const isNext = n.editor.isNext;
    let calls = 0;
    n.editor.isNext = (...args) => {
      if (++calls === 2) throw new Error('editor destroyed'); // at its turn, after the listener's own look
      return isNext(...args);
    };
    n.press('undo');
    await settle();
    expect(log).toEqual([]);
    n.press('undo');
    await settle();
    expect(log).toEqual(['undo moved']);
  });

  test('a swap in no note neither holds back the typing’s key nor its own toast button', async () => {
    const { log, step } = world();
    const app = mount();
    const n = note();
    n.type('typed');
    const swap = step('swap', { inNotes: [] });
    const write = deferred();
    app.offerUndo(swap, write.promise);
    n.press('undo');
    app.stepInOrder('undo', swap);
    write.resolve();
    await settle();
    expect(n.text()).toBe('');
    expect(log).toEqual(['undo swap']);
  });
});

type Edit = 'type' | 'remove' | 'move';

/** Makes the edits in a note, then presses the keys: at once over slow undos, or each after the one before. */
async function play(edits: Edit[], keys: Command[], atOnce: boolean) {
  const { log, step } = world();
  const app = mount();
  const n = note();
  for (const [i, edit] of edits.entries()) {
    if (edit === 'type') {
      n.type(`t${i} `);
      continue;
    }
    // A move empties the typing's history as it happens, and again as it is undone or redone.
    if (edit === 'move') n.editor.startOver();
    const change = (what: Command) => async () => {
      await new Promise((resolve) => setImmediate(resolve));
      if (edit === 'move') n.editor.startOver();
      log.push(`${what} ${edit} ${i}`);
    };
    app.offerUndo(step(`${edit} ${i}`, { inNotes: ['n'], undo: change('undo'), redo: change('redo') }), Promise.resolve());
    await settle();
  }
  for (const command of keys) {
    n.press(command);
    if (!atOnce) await settle();
  }
  await settle();
  const end = { log, text: n.text(), undo: app.history.nextUndo()?.label, redo: app.history.nextRedo()?.label };
  cleanups.splice(0).forEach((cleanup) => cleanup());
  return end;
}

describe('keys in a note, pressed quickly: without a failure or a new step they end as slow ones do', () => {
  const Z = 'undo' as const;
  const Y = 'redo' as const;
  test.each([
    ['typing and two removed links', ['type', 'remove', 'type', 'remove'], [Z, Z, Z], ['undo remove 3', 'undo remove 1'], 't0 '],
    ['a move, typing and a removed link', ['move', 'type', 'remove'], [Z, Z, Z], ['undo remove 2', 'undo move 0'], ''],
    ['undo, undo, redo, redo', ['type', 'remove'], [Z, Z, Y, Y], ['undo remove 1', 'redo remove 1'], 't0 '],
  ] as const)('%s', async (_, edits, keys, log, text) => {
    const fast = await play([...edits], [...keys], true);
    expect(fast).toMatchObject({ log, text });
    expect(fast).toEqual(await play([...edits], [...keys], false));
  });

  test('random edits and keys (fixed seed)', async () => {
    let seed = 2024;
    const random = <T,>(of: readonly T[]) => of[Math.floor(((seed = (seed * 48271) % 2147483647) / 2147483647) * of.length)]!;
    for (let trial = 0; trial < 60; trial++) {
      const edits = Array.from({ length: random([2, 3, 4, 5, 6]) }, () => random<Edit>(['type', 'type', 'remove', 'remove', 'move']));
      const keys = Array.from({ length: 8 }, () => random<Command>(['undo', 'undo', 'redo']));
      expect({ edits, keys, ...(await play(edits, keys, true)) }).toEqual({ edits, keys, ...(await play(edits, keys, false)) });
    }
  });
});
