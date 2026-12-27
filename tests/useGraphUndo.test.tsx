// How the app asks its undo history (src/app/useGraphUndo.ts): as the key or button is pressed, before
// anything is saved or awaited, and in a note only for a change that note knows. The window's key
// listener and the toast's buttons run in the app: flow F91.

import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { noteKey, useGraphUndo } from '../src/app/useGraphUndo';
import type { OpenEditor } from '../src/editor/openEditors';
import { UndoHistory, type Asked, type UndoStep } from '../src/ui/undoHistory';

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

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

/** The hook, with saves that finish when the test says. */
function mount() {
  let saved = deferred<boolean>();
  const toasts: string[] = [];
  let hook!: ReturnType<typeof useGraphUndo>;
  function Host() {
    hook = useGraphUndo({
      pendingSaved: () => saved.promise,
      selectedIdRef: { current: null },
      clearSelected: () => {},
      refresh: async () => {},
      reportError: (error) => void toasts.push(String(error)),
      showToast: ({ message }) => void toasts.push(message),
    });
    return null;
  }
  renderToStaticMarkup(<Host />);
  return {
    ...hook,
    toasts,
    async save(ok = true) {
      saved.resolve(ok);
      await settle();
      saved = deferred<boolean>();
    },
  };
}

describe('useGraphUndo: a key or a toast button asks at once', () => {
  test('a step that arrives while a save is running is not undone in its place', async () => {
    const { log, step } = world();
    const app = mount();
    app.history.record(step('a'));
    app.stepInOrder('undo');
    app.history.record(step('b'));
    await app.save();
    expect(log).toEqual([]);
    expect(app.toasts).toEqual([]); // the save's own message is what is seen when it fails; nothing is added
  });

  test('the save fails: nothing is undone, by this key or the one behind it', async () => {
    const { log, step } = world();
    const app = mount();
    app.history.record(step('a'));
    app.history.record(step('b'));
    app.stepInOrder('undo');
    app.stepInOrder('undo');
    await app.save(false);
    await app.save();
    expect(log).toEqual([]);
    expect(app.toasts).toEqual([]);
  });

  test('a held key over a slow save walks back step by step', async () => {
    const { log, step } = world();
    const app = mount();
    for (const name of ['a', 'b', 'c']) app.history.record(step(name));
    for (let i = 0; i < 3; i++) app.stepInOrder('undo');
    for (let i = 0; i < 3; i++) await app.save();
    expect(log).toEqual(['undo c', 'undo b', 'undo a']);
    expect(app.toasts).toEqual(['Undone: c', 'Undone: b', 'Undone: a']);
  });

  test('a toast button clicked twice takes its own step only', async () => {
    const { log, step } = world();
    const app = mount();
    app.history.record(step('a'));
    const b = step('b');
    app.history.record(b);
    app.stepInOrder('undo', b);
    app.stepInOrder('undo', b);
    await app.save();
    await app.save();
    expect(log).toEqual(['undo b']);
    app.stepInOrder('redo', b);
    app.stepInOrder('redo', b);
    await app.save();
    await app.save();
    expect(log).toEqual(['undo b', 'redo b']);
  });
});

/** A note's editor: `newest` is the change in it that is newer than its typing. */
function note(newest: () => UndoStep | null) {
  const ran: string[] = [];
  const editor = { entityId: 'n', isNext: (step: UndoStep | null) => !!step && step === newest(), run: (command: string) => void ran.push(command) };
  return { editor: editor as unknown as OpenEditor, ran };
}

describe('noteKey: a key pressed in a note while something runs', () => {
  const graph = (asked: Asked) => asked.run().then(() => {});

  test('asked for a change in the note that then fails: neither an older change nor the typing is undone', async () => {
    for (const inNotes of [['n', 'other'], []] /* a move; a removal, which names no note until written */) {
      const { log, step } = world();
      const history = new UndoHistory();
      history.record(step('older', { inNotes: ['n'] }));
      const write = deferred();
      history.record(step('move', { inNotes }), write.promise);
      const { editor, ran } = note(() => history.nextUndo()); // the older one is what is next once it fails
      const first = noteKey(history, editor, 'undo', graph);
      const second = noteKey(history, editor, 'undo', graph);
      write.reject(new Error('disk full'));
      await first();
      await second();
      expect(log).toEqual([]);
      expect(ran).toEqual([]);
    }
  });

  test('a change that arrives meanwhile is not undone in its place', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    const moved = step('moved', { inNotes: ['n'] });
    history.record(moved);
    const { editor, ran } = note(() => moved);
    const key = noteKey(history, editor, 'undo', graph);
    history.record(step('newer'));
    await key();
    expect(log).toEqual([]);
    expect(ran).toEqual([]);
  });

  test('a key meant for the typing stays the editor’s, also when an unrelated write fails, and takes no step', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    const write = deferred();
    history.record(step('delete'), write.promise);
    const { editor, ran } = note(() => null);
    const key = noteKey(history, editor, 'undo', graph);
    expect(history.ask('undo').step?.label).toBe('delete');
    write.reject(new Error('disk full'));
    await key();
    expect(ran).toEqual(['undo']);
    expect(log).toEqual([]);
  });

  test('held on a change in the note: the graph’s undo, then the next', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    const removed = step('removed', { inNotes: ['n'] });
    const moved = step('moved', { inNotes: ['n'] });
    history.record(removed);
    history.record(moved);
    const { editor, ran } = note(() => history.nextUndo());
    const keys = [noteKey(history, editor, 'undo', graph), noteKey(history, editor, 'undo', graph)];
    for (const key of keys) await key();
    expect(log).toEqual(['undo moved', 'undo removed']);
    expect(ran).toEqual([]);
  });
});
