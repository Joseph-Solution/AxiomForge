// The window's graph undo history (src/ui/undoHistory.ts, docs/architecture/undo.md).

import { describe, expect, test } from 'bun:test';
import { StateChangedError } from '../src/store/interface';
import { pinnedStep } from '../src/ui/entitySteps';
import { UndoHistory, type UndoStep } from '../src/ui/undoHistory';
import { addEntity, newStore } from './helpers';

/** A counter the steps change, standing in for the graph. */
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

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('UndoHistory', () => {
  test('undo and redo go back and forth through the steps, newest first', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    history.record(step('b'));
    expect((await history.undo()).kind).toBe('done');
    expect((await history.undo()).kind).toBe('done');
    expect((await history.undo()).kind).toBe('empty');
    expect((await history.redo()).kind).toBe('done');
    expect(history.nextUndo()?.label).toBe('a');
    expect(history.nextRedo()?.label).toBe('b');
    expect(log).toEqual(['undo b', 'undo a', 'redo a']);
  });

  test('a new step clears what could be redone', async () => {
    const { step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    await history.undo();
    expect(history.nextRedo()?.label).toBe('a');
    history.record(step('b'));
    expect(history.nextRedo()).toBeNull();
    expect((await history.redo()).kind).toBe('empty');
  });

  test('an undo pressed while the step is still being written waits for the write', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    const write = deferred();
    history.record(step('b'), write.promise.then(() => void log.push('b written')));
    const undone = history.undo();
    await new Promise((r) => setTimeout(r, 10));
    expect(log).toEqual([]); // not before b is written, and not a in its place
    write.resolve();
    expect((await undone).kind).toBe('done');
    expect(log).toEqual(['b written', 'undo b']);
  });

  test('a step whose write failed goes away, and the undo asked for it takes no other', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    const write = deferred();
    history.record(step('b'), write.promise);
    const undone = history.undo();
    write.reject(new Error('disk full'));
    expect((await undone).kind).toBe('empty');
    expect(log).toEqual([]);
    expect((await history.undo()).kind).toBe('done'); // asked again: now that is the older one
    expect(log).toEqual(['undo a']);
  });

  test('a step recorded while an undo waits is not undone in its place', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    const write = deferred();
    history.record(step('a'), write.promise);
    const undone = history.undo();
    history.record(step('b'));
    write.resolve();
    expect((await undone).kind).toBe('empty');
    expect(log).toEqual([]);
    expect(history.nextUndo()?.label).toBe('b');
  });

  test('two presses and the first step’s write fails: the second does nothing either', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    history.record(step('b'));
    const write = deferred();
    history.record(step('c'), write.promise);
    const all = [history.undo(), history.undo()];
    write.reject(new Error('disk full'));
    expect((await Promise.all(all)).map((o) => o.kind)).toEqual(['empty', 'empty']);
    expect(log).toEqual([]);
  });

  test('press, new step, press: the second press takes the new step', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    const write = deferred();
    history.record(step('a'), write.promise);
    const first = history.undo();
    history.record(step('b'));
    const second = history.undo();
    write.resolve();
    expect((await first).kind).toBe('empty');
    expect(await second).toMatchObject({ kind: 'done', step: { label: 'b' } });
    expect(log).toEqual(['undo b']);
  });

  test('a key held over slow saves walks back step by step, and a redo asked meanwhile redoes the last', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    const first = deferred();
    history.record(step('b'), first.promise);
    const second = deferred();
    history.record(step('c'), second.promise);
    const all = [history.undo(), history.undo(), history.undo(), history.redo()];
    second.resolve();
    await new Promise((r) => setTimeout(r, 5));
    first.resolve();
    await Promise.all(all);
    expect(log).toEqual(['undo c', 'undo b', 'undo a', 'redo a']);
  });

  test('a redo takes the step asked for too: a new step meanwhile, or a failed redo, drops it', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    history.record(step('b', { redo: () => Promise.reject(new Error('database is locked')) }));
    await history.undo();
    await history.undo();
    const redone = [history.redo(), history.redo(), history.redo()];
    expect((await Promise.all(redone)).map((o) => o.kind)).toEqual(['done', 'failed', 'empty']);
    expect(log).toEqual(['undo b', 'undo a', 'redo a']);
    const waiting = history.redo();
    history.record(step('c'));
    expect((await waiting).kind).toBe('empty');
  });

  test('an undo that fails or is refused drops what was asked behind it', async () => {
    for (const error of [new Error('database is locked'), new StateChangedError(['b'])]) {
      const { log, step } = world();
      const history = new UndoHistory();
      history.record(step('a'));
      history.record(step('b', { undo: () => Promise.reject(error) }));
      const all = await Promise.all([history.undo(), history.undo()]);
      expect(all[1]!.kind).toBe('empty');
      expect(log).toEqual([]);
    }
  });

  test('what must be saved first fails: nothing is undone, then or by what was asked meanwhile', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    history.record(step('b'));
    const all = [history.ask('undo').run(async () => false), history.ask('undo').run(async () => true)];
    expect((await Promise.all(all)).map((o) => o.kind)).toEqual(['empty', 'empty']);
    expect(log).toEqual([]);
    expect((await history.undo()).kind).toBe('done');
  });

  test('asked for one step only (a toast’s button): a second click undoes no older one', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    const b = step('b');
    history.record(b);
    const clicks = [history.ask('undo', b), history.ask('undo', b)];
    expect(clicks.map((c) => c.step?.label)).toEqual(['b', undefined]);
    await Promise.all(clicks.map((c) => c.run()));
    expect(log).toEqual(['undo b']);
  });

  test('a key that leaves takes no step from the next, and is dropped if one before it didn’t go through', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    const write = deferred();
    history.record(step('b'), write.promise);
    const left = history.ask('undo');
    expect(left.leave()).toBe(true);
    const first = history.undo(); // still b
    const note = history.ask('undo');
    write.reject(new Error('disk full'));
    await first;
    expect(note.leave()).toBe(false);
    expect(left.leave()).toBe(false);
    expect(log).toEqual([]);
  });

  test('a held Ctrl+Z: one step at a time, in order, never two at once', async () => {
    const running: string[] = [];
    let overlap = false;
    const slow = (name: string): UndoStep => ({
      label: name,
      what: name,
      ids: [],
      undo: async () => {
        if (running.length) overlap = true;
        running.push(name);
        await new Promise((r) => setTimeout(r, 5));
        running.pop();
      },
    });
    const history = new UndoHistory();
    for (const name of ['a', 'b', 'c']) history.record(slow(name));
    const outcomes = await Promise.all([history.undo(), history.undo(), history.undo(), history.undo()]);
    expect(outcomes.map((o) => (o.kind === 'done' ? o.step.label : o.kind))).toEqual(['c', 'b', 'a', 'empty']);
    expect(overlap).toBe(false);
  });

  test('a refused step is dropped, and the steps before it stay', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    history.record(step('b', { undo: () => Promise.reject(new StateChangedError(['b'])) }));
    const outcome = await history.undo();
    expect(outcome.kind).toBe('refused');
    expect(history.nextUndo()?.label).toBe('a');
    expect(history.nextRedo()).toBeNull();
    await history.undo();
    expect(log).toEqual(['undo a']);
  });

  test('a failed undo keeps the step, and trying again works', async () => {
    const { log, step } = world();
    let fail = true;
    const history = new UndoHistory();
    history.record(step('a', { undo: async () => (fail ? Promise.reject(new Error('database is locked')) : void log.push('undo a')) }));
    expect((await history.undo()).kind).toBe('failed');
    expect(history.nextUndo()?.label).toBe('a');
    fail = false;
    expect((await history.undo()).kind).toBe('done');
    expect(log).toEqual(['undo a']);
  });

  test('a step without redo is undone once and not offered again', async () => {
    const { step } = world();
    const history = new UndoHistory();
    history.record(step('a', { redo: undefined }));
    expect((await history.undo()).kind).toBe('done');
    expect(history.nextRedo()).toBeNull();
  });

  test('a step recorded while an undo runs: that undo can no longer be redone', async () => {
    const { step } = world();
    const history = new UndoHistory();
    const running = deferred();
    history.record(step('a', { undo: () => running.promise }));
    const undone = history.undo();
    await new Promise((r) => setTimeout(r, 0));
    history.record(step('b'));
    running.resolve();
    expect((await undone).kind).toBe('done');
    expect(history.nextRedo()).toBeNull();
    expect(history.nextUndo()?.label).toBe('b');
  });

  test('steps naming an entity deleted for good are forgotten, in both directions', async () => {
    const { step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    history.record(step('b', { ids: ['b', 'shared'] }));
    history.record(step('c'));
    await history.undo(); // c can be redone
    history.forget(['shared', 'c']);
    expect(history.nextUndo()?.label).toBe('a');
    expect(history.nextRedo()).toBeNull();
  });

  test('keeps the newest steps up to its limit, and clear() empties it', async () => {
    const { step } = world();
    const changes: number[] = [];
    const history = new UndoHistory({ limit: 2, onChange: () => changes.push(1) });
    for (const name of ['a', 'b', 'c']) history.record(step(name));
    expect((await history.undo()).kind).toBe('done');
    expect((await history.undo()).kind).toBe('done');
    expect((await history.undo()).kind).toBe('empty');
    history.clear();
    expect(history.nextRedo()).toBeNull();
    expect(changes.length).toBeGreaterThan(0);
  });
});

describe('undo of a pin (T1.14)', () => {
  test('takes it back and does it again; refused when another window did so, or deleted the note', async () => {
    const store = await newStore();
    const id = await addEntity(store, 'a');
    const isPinned = async () => (await store.getEntity(id))!.pinnedAt !== null;
    const history = new UndoHistory();
    for (const pinned of [true, false]) {
      history.record(pinnedStep(store, id, 'a', pinned), store.setPinned(id, pinned));
      expect((await history.undo()).kind).toBe('done');
      expect(await isPinned()).toBe(!pinned);
      expect((await history.redo()).kind).toBe('done');
      expect(await isPinned()).toBe(pinned);
    }
    await store.setPinned(id, true); // elsewhere: what the undo of "Unpinned" would do
    expect((await history.undo()).kind).toBe('refused');
    await store.deleteEntity(id);
    expect((await history.undo()).kind).toBe('refused');
    expect(history.nextUndo()).toBeNull();
  });
});
