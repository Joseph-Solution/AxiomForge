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

  test('a change whose write fails keeps what could be redone; one that lands empties it', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    history.record(step('b'));
    await history.undo();
    expect(history.nextRedo()?.label).toBe('b');

    const failed = deferred();
    history.record(step('dup'), failed.promise);
    failed.reject(new Error('already linked'));
    await Promise.resolve();
    await Promise.resolve();
    expect(history.nextRedo()?.label).toBe('b');
    expect((await history.redo()).kind).toBe('done');
    expect(log).toEqual(['undo b', 'redo b']);

    await history.undo();
    expect(history.nextRedo()?.label).toBe('b');
    const landed = deferred();
    history.record(step('c'), landed.promise);
    expect(history.nextRedo()?.label).toBe('b'); // still kept until the write lands
    landed.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(history.nextRedo()).toBeNull();
    expect((await history.redo()).kind).toBe('empty');
  });

  test('a redo pressed while a change is held waits for it, for both outcomes', async () => {
    for (const outcome of ['lands', 'fails'] as const) {
      const { log, step } = world();
      const history = new UndoHistory();
      history.record(step('a'));
      await history.undo();
      const pending = deferred();
      history.record(step('b'), pending.promise);
      const redone = history.redo();
      await new Promise((r) => setTimeout(r, 10));
      expect(log).toEqual(['undo a']); // waits for pending write before deciding

      if (outcome === 'lands') {
        pending.resolve();
        expect((await redone).kind).toBe('empty');
        expect(history.nextRedo()).toBeNull();
        expect((await history.redo()).kind).toBe('empty');
        expect(log).toEqual(['undo a']);
      } else {
        pending.reject(new Error('refused'));
        expect((await redone).kind).toBe('empty'); // surprised: does nothing for the held press
        expect(history.nextRedo()?.label).toBe('a'); // redo list preserved
        expect((await history.redo()).kind).toBe('done'); // fresh press redoes a
        expect(log).toEqual(['undo a', 'redo a']);
      }
    }
  });

  test('an undo and a redo pressed in quick turn still work with pending and settled writes', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    const pending = deferred();
    history.record(step('b'), pending.promise);
    const pair = [history.undo(), history.redo()];
    pending.resolve();
    expect((await Promise.all(pair)).map((o) => o.kind)).toEqual(['done', 'done']);
    expect(log).toEqual(['undo b', 'redo b']);
    const settledPair = [history.undo(), history.redo()];
    expect((await Promise.all(settledPair)).map((o) => o.kind)).toEqual(['done', 'done']);
    expect(log).toEqual(['undo b', 'redo b', 'undo b', 'redo b']);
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
  });

  test('a redo waiting behind an undo when a new step is recorded: neither is taken', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    const write = deferred();
    history.record(step('a'), write.promise);
    const all = [history.undo(), history.redo()];
    history.record(step('b'));
    write.resolve();
    expect((await Promise.all(all)).map((o) => o.kind)).toEqual(['empty', 'empty']);
    expect(log).toEqual([]);
  });

  test('a write that failed is never undone, also when the history never heard of the failure', async () => {
    const { log, step } = world();
    const history = new UndoHistory({
      onChange: () => {
        throw new Error('broken listener'); // record() ends before it listens to the write
      },
    });
    const write = deferred();
    expect(() => history.record(step('a'), write.promise)).toThrow('broken listener');
    write.reject(new Error('disk full'));
    expect((await history.undo()).kind).toBe('empty');
    expect(log).toEqual([]);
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

  test('a toast’s button asks for its own step only: a second click undoes no older one', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    const b = step('b');
    history.record(b);
    const pressed = history.press();
    await Promise.all([history.undo(pressed, b), history.undo(pressed, b)]);
    expect(log).toEqual(['undo b']);
    await history.undo(); // two can be redone now, a first
    const a = history.nextRedo()!;
    await Promise.all([history.redo(pressed, a), history.redo(pressed, a)]);
    expect(log).toEqual(['undo b', 'undo a', 'redo a']);
  });

  test('a held key’s repeats stand for its first press: after something unexpected, nothing until pressed anew', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    history.record(step('b'));
    await history.undo(history.press(false));
    await history.undo(history.press(true)); // undoing is expected: the hold goes on
    expect(log).toEqual(['undo b', 'undo a']);
    history.record(step('c'));
    expect((await history.undo(history.press(true))).kind).toBe('empty');
    expect((await history.redo(history.press(true))).kind).toBe('empty');
    expect((await history.undo(history.press(false))).kind).toBe('done');
    expect(log).toEqual(['undo b', 'undo a', 'undo c']);
  });

  test('steps forgotten or cleared while an undo waits: no other is taken; one asked after takes what is on top', async () => {
    for (const gone of [(history: UndoHistory) => history.forget(['b']), (history: UndoHistory) => history.clear()]) {
      const { log, step } = world();
      const history = new UndoHistory();
      history.record(step('a'));
      const write = deferred();
      history.record(step('b'), write.promise);
      const before = history.undo();
      gone(history);
      const after = history.undo();
      expect(history.surprisedSince(2)).toBe(true); // the count after the two steps: a waiting key is dropped
      write.resolve();
      expect((await before).kind).toBe('empty');
      await after;
      expect(log).toEqual(history.nextRedo() ? ['undo a'] : []);
    }
  });

  test('forgetting what no step names drops nothing', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    const pressed = history.press();
    history.forget(['elsewhere']);
    await history.undo(pressed);
    expect(log).toEqual(['undo a']);
  });

  test('a step recorded while an undo runs: keys pressed after it walk back from the new one', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    const running = deferred();
    history.record(step('x'));
    history.record(step('a', { undo: () => running.promise.then(() => void log.push('undo a')) }));
    const first = history.undo();
    await new Promise((r) => setTimeout(r, 0));
    history.record(step('b'));
    const behind = [history.undo(), history.undo()];
    running.resolve();
    await Promise.all([first, ...behind]);
    expect(log).toEqual(['undo a', 'undo b', 'undo x']);
  });

  test('an undo that throws before its first await counts as failed too', async () => {
    const { log, step } = world();
    const history = new UndoHistory();
    history.record(step('a'));
    history.record(
      step('b', {
        undo: () => {
          throw new Error('broken');
        },
      }),
    );
    const outcomes = await Promise.all([history.undo(), history.undo()]);
    expect(outcomes.map((o) => o.kind)).toEqual(['failed', 'empty']);
    expect(log).toEqual([]);
    expect(history.nextUndo()?.label).toBe('b');
  });

  test('random undo and redo, pressed at once or one by one, end the same (fixed seed)', async () => {
    let seed = 12345;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let trial = 0; trial < 60; trial++) {
      const limit = 2 + Math.floor(random() * 4);
      const steps = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, i) => ({ name: `s${i}`, redo: random() > 0.3 }));
      const keys = Array.from({ length: 8 }, () => (random() < 0.55 ? 'undo' : 'redo') as 'undo' | 'redo');
      const run = async (atOnce: boolean) => {
        const { log, step } = world();
        const history = new UndoHistory({ limit });
        for (const { name, redo } of steps) history.record(step(name, redo ? {} : { redo: undefined }));
        if (atOnce) await Promise.all(keys.map((command) => history[command](history.press())));
        else for (const command of keys) await history[command](history.press());
        return { log, undo: history.nextUndo()?.label, redo: history.nextRedo()?.label };
      };
      expect(await run(true)).toEqual(await run(false));
    }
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
