import { describe, expect, test, spyOn } from 'bun:test';
import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Fragment, Schema, Slice, type Node as PMNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { BLOCK_ID_ATTR, BlockId, assignBlockIds, createBlockIdPlugin, insertBlockBefore, stripBlockIds } from '../src/editor/blockIdExt';
import { findBlockPos } from '../src/editor/blockReveal';
import { createEditorExtensions } from '../src/editor/extensions';
import { STORE_SYNC_META, chipRemapTransaction } from '../src/editor/chipSync';
import { SaveScheduler, flushPendingSaves, settleBeforeClose, stagePendingSaves } from '../src/editor/saveScheduler';
import { BodyVersions } from '../src/editor/bodyVersions';
import { contentVersion } from '../src/core/version';
import { textDoc } from '../src/core/tiptap';
import { addEntity, newProfile } from './helpers';

const schema = getSchema([StarterKit, BlockId]);

function counter(prefix = 'ID') {
  let n = 0;
  return () => `${prefix}${++n}`;
}

function docFromJSON(json: unknown) {
  return schema.nodeFromJSON(json);
}

/** [type, blockId] for every node that carries a blockId attribute, in document order. */
function blockIds(node: PMNode): Array<[string, string | null]> {
  const ids: Array<[string, string | null]> = [];
  node.descendants((child) => {
    if (BLOCK_ID_ATTR in child.attrs) ids.push([child.type.name, child.attrs[BLOCK_ID_ATTR]]);
    return true;
  });
  return ids;
}

const p = (text: string, blockId?: string) => ({
  type: 'paragraph',
  ...(blockId ? { attrs: { blockId } } : {}),
  content: text ? [{ type: 'text', text }] : [],
});

describe('block IDs', () => {
  test('every block node type at any depth gets a unique ID; existing IDs are kept', () => {
    const doc = docFromJSON({
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1, blockId: 'KEEP' }, content: [{ type: 'text', text: 'H' }] },
        p('para'),
        { type: 'bulletList', content: [{ type: 'listItem', content: [p('li')] }] },
        { type: 'blockquote', content: [p('quoted')] },
        { type: 'codeBlock', content: [{ type: 'text', text: 'x = 1' }] },
        { type: 'horizontalRule' },
        { type: 'orderedList', content: [{ type: 'listItem', content: [p('one')] }] },
        p('dup', 'KEEP'), // duplicate: the later one is reassigned
      ],
    });
    const state = EditorState.create({ schema, doc });
    const tr = assignBlockIds(state, counter())!;
    expect(tr.getMeta('addToHistory')).toBe(false);
    const next = state.apply(tr);
    expect(blockIds(next.doc)).toEqual([
      ['heading', 'KEEP'],
      ['paragraph', 'ID1'],
      ['bulletList', 'ID2'],
      ['listItem', 'ID3'],
      ['paragraph', 'ID4'],
      ['blockquote', 'ID5'],
      ['paragraph', 'ID6'],
      ['codeBlock', 'ID7'],
      ['horizontalRule', 'ID8'],
      ['orderedList', 'ID9'],
      ['listItem', 'ID10'],
      ['paragraph', 'ID11'],
      ['paragraph', 'ID12'],
    ]);
    expect(assignBlockIds(next)).toBeNull();
  });

  test('splitting a paragraph keeps the ID on the first half and gives the second a new one', () => {
    const doc = docFromJSON({ type: 'doc', content: [p('hello world', 'ORIG')] });
    let state = EditorState.create({ schema, doc, plugins: [createBlockIdPlugin(counter('NEW'))] });
    state = state.apply(state.tr.split(1 + 'hello'.length));
    expect(blockIds(state.doc)).toEqual([
      ['paragraph', 'ORIG'],
      ['paragraph', 'NEW1'],
    ]);
  });

  test('pasting regenerates every block ID (nested too) and keeps the content', () => {
    const pasted = new Slice(
      docFromJSON({
        type: 'doc',
        content: [p('copy', 'A'), { type: 'bulletList', attrs: { blockId: 'L' }, content: [{ type: 'listItem', attrs: { blockId: 'LI' }, content: [p('item', 'P')] }] }],
      }).content,
      0,
      0,
    );
    const stripped = stripBlockIds(pasted);
    const wrapper = schema.node('doc', null, stripped.content);
    expect(blockIds(wrapper).map(([, id]) => id)).toEqual([null, null, null, null]);
    expect(wrapper.textContent).toBe('copyitem');
  });

  test('plain text pasted into a code block is kept as text (no block to strip)', () => {
    const doc = docFromJSON({ type: 'doc', content: [{ type: 'codeBlock', attrs: { blockId: 'C' }, content: [{ type: 'text', text: 'x' }] }] });
    // What ProseMirror makes of two lines of plain text pasted into a code block: bare text.
    const pasted = new Slice(Fragment.from(schema.text('first line\nsecond line')), 0, 0);
    const stripped = stripBlockIds(pasted);
    expect(stripped.content.firstChild!.text).toBe('first line\nsecond line');
    const state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 2) });
    const next = state.apply(state.tr.replaceSelection(stripped));
    expect(next.doc.firstChild!.textContent).toBe('xfirst line\nsecond line');
    expect(blockIds(next.doc)).toEqual([['codeBlock', 'C']]);
  });

  test('a drag-move inside the editor keeps IDs; paste and drag-copy strip them', () => {
    const plugin = createBlockIdPlugin();
    const slice = new Slice(docFromJSON({ type: 'doc', content: [p('moved', 'KEEP')] }).content, 0, 0);
    const transform = plugin.props.transformPasted!;
    const idOf = (s: Slice) => s.content.firstChild!.attrs[BLOCK_ID_ATTR];
    const view = (dragging: { move: boolean } | null) => ({ dragging }) as unknown as EditorView;
    expect(idOf(transform.call(plugin, slice, view({ move: true }), false))).toBe('KEEP');
    expect(idOf(transform.call(plugin, slice, view({ move: false }), false))).toBeNull();
    expect(idOf(transform.call(plugin, slice, view(null), false))).toBeNull();
  });
});

describe('chip remap', () => {
  // Minimal schema with the T0.3 chip node shape.
  const chipSchema = new Schema({
    nodes: {
      doc: { content: 'block+' },
      paragraph: { group: 'block', content: 'inline*' },
      text: { group: 'inline' },
      relationLink: {
        group: 'inline',
        inline: true,
        atom: true,
        attrs: { relationId: { default: '' }, targetId: { default: '' } },
      },
    },
  });
  const chip = (relationId: string) => ({ type: 'relationLink', attrs: { relationId, targetId: 'T' } });

  test('patches the nth chip carrying `from`, outside undo history', () => {
    const doc = chipSchema.nodeFromJSON({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'typed while saving ' }, chip('X')] },
        { type: 'paragraph', content: [chip('R'), { type: 'text', text: ' ' }, chip('R')] },
      ],
    });
    const state = EditorState.create({ schema: chipSchema, doc });
    // The store saw [R, R] (before X was typed): occurrence 1 is stale, nth 1 is not.
    const tr = chipRemapTransaction(state, [{ occurrence: 1, nth: 1, from: 'R', to: 'R2' }])!;
    expect(tr.getMeta('addToHistory')).toBe(false);
    expect(tr.getMeta(STORE_SYNC_META)).toBe(true);
    const ids: string[] = [];
    state.apply(tr).doc.descendants((n) => {
      if (n.type.name === 'relationLink') ids.push(n.attrs.relationId);
    });
    expect(ids).toEqual(['X', 'R', 'R2']);
    expect(chipRemapTransaction(state, [])).toBeNull();
  });
});

describe('SaveScheduler', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test('debounces bursts into one save with the latest snapshot', async () => {
    let value = 0;
    const saved: number[] = [];
    const s = new SaveScheduler({ snapshot: () => value, task: async (v) => void saved.push(v), delayMs: 20 });
    for (value = 1; value <= 3; value++) s.schedule();
    await sleep(60);
    expect(saved).toEqual([4]);
  });

  test('never runs two saves at once; edits during a save coalesce into one follow-up', async () => {
    let value = 0;
    let running = 0;
    let maxRunning = 0;
    const saved: number[] = [];
    const s = new SaveScheduler({
      snapshot: () => value,
      task: async (v) => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await sleep(30);
        saved.push(v);
        running--;
      },
      delayMs: 5,
    });
    value = 1;
    s.schedule();
    await sleep(15); // first save in flight
    value = 2;
    s.schedule();
    value = 3;
    s.schedule();
    await sleep(100);
    expect(saved).toEqual([1, 3]);
    expect(maxRunning).toBe(1);
  });

  test('flush saves immediately, snapshots synchronously, and is a no-op when clean', async () => {
    let value = 'a';
    const saved: string[] = [];
    const s = new SaveScheduler({ snapshot: () => value, task: async (v) => void saved.push(v), delayMs: 1000 });
    s.schedule();
    const done = s.flush();
    value = 'changed after flush';
    await done;
    expect(saved).toEqual(['a']);
    await s.flush();
    expect(saved).toEqual(['a']);
    expect(s.pending).toBe(false);
  });

  test('busy from the edit until it is stored, also while its save waits or runs, when nothing is pending', async () => {
    const states: boolean[][] = [];
    const note = () => states.push([s.pending, s.busy]);
    const s: SaveScheduler<string> = new SaveScheduler({ snapshot: () => 'a', task: async () => void note(), delayMs: 1000 });
    note();
    s.schedule();
    note();
    const done = s.flush();
    note(); // taken, and not started yet
    await done;
    note();
    expect(states).toEqual([[false, false], [true, true], [false, true], [false, true], [false, false]]);
  });

  /** A task that fails until `ok` is set, recording every attempt. */
  function flaky<T>() {
    const state = { ok: false, attempts: [] as T[], saved: [] as T[] };
    const task = async (v: T) => {
      state.attempts.push(v);
      if (!state.ok) throw new Error('disk full');
      state.saved.push(v);
    };
    return { state, task };
  }

  test('a failed save stays pending: flush rejects, and every flush retries the kept snapshot', async () => {
    let value = 'typed';
    const errors: unknown[] = [];
    const { state, task } = flaky<string>();
    const s = new SaveScheduler({ snapshot: () => value, task, delayMs: 1000, onError: (e) => errors.push(e) });
    s.schedule();
    await expect(s.flush()).rejects.toThrow('disk full');
    expect(s.pending).toBe(true);
    value = 'editor gone'; // e.g. unmounted: the retry must not need a fresh snapshot
    await expect(s.flush()).rejects.toThrow('disk full');
    expect(state.attempts).toEqual(['typed', 'typed']);
    expect(errors).toHaveLength(2);

    state.ok = true;
    await s.flush();
    expect(state.saved).toEqual(['typed']);
    expect(s.pending).toBe(false);
  });

  test('newer edits replace a failed snapshot, so an old one is never written over them', async () => {
    let value = 'v1';
    const { state, task } = flaky<string>();
    const s = new SaveScheduler({ snapshot: () => value, task, delayMs: 1000, onError: () => {} });
    s.schedule();
    await s.flush().catch(() => {});
    value = 'v2';
    s.schedule();
    state.ok = true;
    await s.flush();
    await s.flush();
    expect(state.saved).toEqual(['v2']);
    expect(s.pending).toBe(false);
  });

  test('flushPendingSaves waits for a save queued behind one that just finished', async () => {
    let value = 'First draft';
    const gates: Array<() => void> = [];
    const saved: string[] = [];
    const s = new SaveScheduler({
      snapshot: () => value,
      task: (v) => new Promise<void>((resolve) => gates.push(() => (saved.push(v), resolve()))),
      delayMs: 1,
    });
    s.schedule();
    await sleep(10); // first save in flight
    value = 'Second draft';
    s.schedule();
    await sleep(10); // the second save is queued behind the first
    gates[0]();
    await sleep(10); // first save finished; second in flight
    expect(gates).toHaveLength(2);

    let flushed = false;
    const done = flushPendingSaves().then(() => (flushed = true));
    await sleep(10);
    expect(flushed).toBe(false); // e.g. a view switch must not read the store yet
    gates[1]();
    await done;
    expect(saved).toEqual(['First draft', 'Second draft']);
  });

  test('flushPendingSaves covers unmounted editors and reports whether everything saved', async () => {
    const { state, task } = flaky<string>();
    // Not referenced anywhere else, like the scheduler of an editor that has unmounted.
    new SaveScheduler({ snapshot: () => 'orphan edit', task, delayMs: 1000, onError: () => {} }).schedule();
    await expect(flushPendingSaves()).rejects.toThrow('disk full');
    state.ok = true;
    await flushPendingSaves();
    expect(state.saved).toEqual(['orphan edit']);
    await flushPendingSaves(); // nothing left
    expect(state.attempts).toEqual(['orphan edit', 'orphan edit']);
  });

  test('stageUnsaved stages the newest unsaved value: pending, in flight, failed, or nothing', async () => {
    let value = 'pending';
    const staged: string[] = [];
    let release = () => {};
    let fail = false;
    const s = new SaveScheduler({
      snapshot: () => value,
      task: (v) =>
        new Promise<void>((resolve, reject) => {
          release = () => (fail ? reject(new Error(`could not save ${v}`)) : resolve());
        }),
      delayMs: 1000,
      onError: () => {},
      stage: (v) => void staged.push(v),
    });
    s.stageUnsaved(); // nothing unsaved yet
    expect(staged).toEqual([]);

    s.schedule();
    s.stageUnsaved(); // debounced, not started: a fresh snapshot
    const inFlight = s.flush();
    await sleep(0); // the save has started
    value = 'typed during the save';
    s.stageUnsaved(); // not dirty: the value being saved
    fail = true;
    release();
    await inFlight.catch(() => {});
    s.stageUnsaved(); // the failed value, kept for retry
    expect(staged).toEqual(['pending', 'pending', 'pending']);

    fail = false;
    const retry = s.flush();
    await sleep(0);
    release();
    await retry;
    s.stageUnsaved(); // all saved
    expect(staged).toEqual(['pending', 'pending', 'pending']);
  });

  test('stagePendingSaves reports an edit that could not be staged', async () => {
    const { state, task } = flaky<string>();
    const s = new SaveScheduler({
      snapshot: () => 'too big',
      task,
      delayMs: 1000,
      onError: () => {},
      stage: () => {
        throw new Error('quota exceeded');
      },
    });
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    s.schedule();
    expect(stagePendingSaves()).toBe(false);
    await s.flush().catch(() => {});
    expect(stagePendingSaves()).toBe(false); // the failed save is still unsaved and unstaged
    expect(logged).toHaveBeenCalledTimes(2);
    logged.mockRestore();
    state.ok = true;
    await flushPendingSaves(); // leave nothing unsaved for the next test
  });

  test('closing waits for edits made while it waits, not just the ones pending when it started', async () => {
    let value = 'before close';
    const saved: string[] = [];
    const staged: string[] = [];
    let release = () => {};
    const s = new SaveScheduler({
      snapshot: () => value,
      task: (v) => new Promise<void>((resolve) => (release = () => (saved.push(v), resolve()))),
      delayMs: 1000,
      stage: (v) => void staged.push(v),
    });
    s.schedule();
    const close = { safe: null as boolean | null };
    const closing = settleBeforeClose().then((ok) => (close.safe = ok));
    await sleep(0); // the first save is in flight
    value = 'typed while closing';
    s.schedule();
    release();
    await sleep(0);
    expect(close.safe).toBeNull(); // still waiting: the newer edit isn't saved yet
    release();
    await closing;
    expect(close.safe).toBe(true);
    expect(saved).toEqual(['before close', 'typed while closing']);
    expect(s.pending).toBe(false);
  });

  test('closing is safe after a failed save only if the latest edit is durably staged', async () => {
    const { state, task } = flaky<string>();
    let value = 'v1';
    let stagingWorks = false;
    const staged: string[] = [];
    const s = new SaveScheduler({
      snapshot: () => value,
      task,
      delayMs: 1000,
      onError: () => {},
      stage: (v) => {
        if (!stagingWorks) throw new Error('no durable storage');
        staged.push(v);
      },
    });
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    s.schedule();
    expect(await settleBeforeClose()).toBe(false); // neither saved nor staged: keep the window

    stagingWorks = true;
    value = 'v2';
    s.schedule();
    expect(await settleBeforeClose()).toBe(true); // the save failed, but v2 is staged
    expect(staged.at(-1)).toBe('v2');

    // A scheduler that can't stage at all is never reported as safe.
    const unstageable = new SaveScheduler({ snapshot: () => 'x', task, delayMs: 1000, onError: () => {} });
    unstageable.schedule();
    expect(await settleBeforeClose()).toBe(false);
    logged.mockRestore();

    state.ok = true;
    expect(await settleBeforeClose()).toBe(true);
    expect(state.saved.sort()).toEqual(['v2', 'x']);
  });
});

describe('SaveScheduler: a snapshot that cannot be taken', () => {
  test('keeps the edit pending: flush rejects until a snapshot works, then saves it', async () => {
    let failNext = true;
    const saved: string[] = [];
    const errors: unknown[] = [];
    const s = new SaveScheduler({
      snapshot: () => {
        if (failNext) {
          failNext = false;
          throw new Error('editor busy');
        }
        return 'typed';
      },
      task: async (v) => void saved.push(v),
      delayMs: 1000,
      onError: (e) => errors.push(e),
    });
    s.schedule();
    await expect(flushPendingSaves()).rejects.toThrow('editor busy');
    expect(s.pending).toBe(true);
    expect(saved).toEqual([]);
    expect(errors).toHaveLength(1);
    await flushPendingSaves(); // the next snapshot works
    expect(saved).toEqual(['typed']);
    expect(s.pending).toBe(false);
  });

  test('closing is not safe while the edit can be neither saved nor staged', async () => {
    let broken = true;
    const saved: string[] = [];
    const staged: string[] = [];
    const s = new SaveScheduler({
      snapshot: () => {
        if (broken) throw new Error('editor busy');
        return 'typed';
      },
      task: async (v) => void saved.push(v),
      delayMs: 1000,
      onError: () => {},
      stage: (v) => void staged.push(v),
    });
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    s.schedule();
    expect(await settleBeforeClose()).toBe(false);
    expect(saved).toEqual([]);
    logged.mockRestore();
    broken = false;
    expect(await settleBeforeClose()).toBe(true);
    expect(saved).toEqual(['typed']);
  });
});

describe('SaveScheduler: saves behind a slow one are merged', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** A title-like scheduler (no debounce) whose saves finish only when the test says so. */
  function slowSaves(options: { snapshot?: (value: string) => string } = {}) {
    const started: string[] = [];
    const saved: string[] = [];
    const staged: string[] = [];
    const errors: unknown[] = [];
    let value = '';
    let settle: ((error?: Error) => void) | null = null;
    const scheduler = new SaveScheduler<string>({
      snapshot: () => (options.snapshot ? options.snapshot(value) : value),
      task: (v) => {
        expect(settle).toBeNull(); // never two at once
        started.push(v);
        return new Promise<void>((resolve, reject) => {
          settle = (error) => {
            settle = null;
            if (error) return reject(error);
            saved.push(v);
            resolve();
          };
        });
      },
      delayMs: 0,
      onError: (e) => errors.push(e),
      stage: (v) => void staged.push(v),
    });
    return {
      scheduler,
      started,
      saved,
      staged,
      errors,
      /** Edit without letting the timer fire. */
      edit(next: string) {
        value = next;
        scheduler.schedule();
      },
      /** Edit, and let the timer fire. */
      async type(next: string) {
        value = next;
        scheduler.schedule();
        await sleep(5);
      },
      /** Finish the running save, and let the next one start. */
      async finish(error?: Error) {
        settle!(error);
        await sleep(5);
      },
    };
  }

  /** What a promise has done so far. */
  function watch(promise: Promise<void>) {
    const seen = { state: 'waiting' as string };
    promise.then(
      () => (seen.state = 'resolved'),
      (error: Error) => (seen.state = `rejected: ${error.message}`),
    );
    return seen;
  }

  test('keystrokes during a save become one save of the newest value', async () => {
    const s = slowSaves();
    for (const title of ['N', 'Ne', 'New', 'New n', 'New na', 'New nam', 'New name']) await s.type(title);
    expect(s.started).toEqual(['N']);
    await s.finish();
    await s.finish();
    expect(s.saved).toEqual(['N', 'New name']);
    await flushPendingSaves(); // nothing left
    expect(s.started).toEqual(['N', 'New name']);
  });

  test('flush while one save runs and another waits, then more typing: resolves once its edits, or newer ones, are saved', async () => {
    const s = slowSaves();
    await s.type('v1'); // running
    await s.type('v2'); // waiting
    const flushed = watch(flushPendingSaves());
    await s.type('v3'); // replaces v2
    expect(flushed.state).toBe('waiting');
    await s.finish(); // v1: older than the edits flushed
    expect(flushed.state).toBe('waiting');
    expect(s.started).toEqual(['v1', 'v3']);
    await s.type('v4'); // typed while v3 saves: not what the flush waits for
    await s.finish();
    expect(s.saved).toEqual(['v1', 'v3']);
    expect(flushed.state).toBe('resolved');

    const rest = watch(flushPendingSaves()); // v4 is still listed as unsaved
    await sleep(5);
    expect(rest.state).toBe('waiting');
    await s.finish();
    expect(rest.state).toBe('resolved');
    expect(s.saved).toEqual(['v1', 'v3', 'v4']);
  });

  test('flush takes its snapshot at once, in place of the one that waits (an editor about to unmount)', async () => {
    const taken: string[] = [];
    const s = slowSaves({ snapshot: (v) => (taken.push(v), v) });
    await s.type('v1');
    await s.type('v2');
    s.edit('v3');
    const flushed = watch(s.scheduler.flush());
    expect(taken).toEqual(['v1', 'v2', 'v3']);
    await s.finish();
    expect(flushed.state).toBe('waiting');
    await s.finish();
    expect(flushed.state).toBe('resolved');
    expect(s.saved).toEqual(['v1', 'v3']);
  });

  test('stages the waiting value, not the older one being saved', async () => {
    const s = slowSaves();
    await s.type('v1');
    await s.type('v2');
    await s.type('v3');
    expect(stagePendingSaves()).toBe(true);
    await s.finish();
    expect(stagePendingSaves()).toBe(true); // v3 is now being saved
    await s.finish();
    expect(stagePendingSaves()).toBe(true); // nothing unsaved
    expect(s.staged).toEqual(['v3', 'v3']);
  });

  test('a failed save is reported, and the newer one waiting replaces it', async () => {
    const s = slowSaves();
    await s.type('v1');
    await s.type('v2');
    await s.type('v3');
    const flushed = watch(s.scheduler.flush());
    await s.finish(new Error('disk full'));
    expect(s.errors).toHaveLength(1);
    expect(flushed.state).toBe('waiting');
    await s.finish();
    expect(flushed.state).toBe('resolved');
    await flushPendingSaves();
    expect(s.started).toEqual(['v1', 'v3']); // v1 is never written over v3
  });

  test('when the merged save fails too, its value is kept and retried once per flush', async () => {
    const s = slowSaves();
    await s.type('v1');
    await s.type('v2');
    await s.type('v3');
    const flushed = watch(s.scheduler.flush());
    await s.finish();
    await s.finish(new Error('disk full'));
    expect(flushed.state).toBe('rejected: disk full');
    expect(s.scheduler.pending).toBe(true);
    expect(stagePendingSaves()).toBe(true);
    expect(s.staged).toEqual(['v3']);

    const retry = watch(s.scheduler.flush());
    await sleep(5);
    const second = watch(s.scheduler.flush()); // during the retry: joins it
    await s.finish();
    expect([retry.state, second.state]).toEqual(['resolved', 'resolved']);
    expect(s.started).toEqual(['v1', 'v3', 'v3']);
  });

  test('flush rejects when its save fails, even if newer edits were typed meanwhile', async () => {
    const s = slowSaves();
    s.edit('v1');
    const flushed = watch(s.scheduler.flush());
    await sleep(5);
    await s.type('v2'); // waits behind v1
    await s.finish(new Error('disk full'));
    expect(flushed.state).toBe('rejected: disk full'); // neither v1 nor v2 is in the store
    await s.finish();
    expect(s.saved).toEqual(['v2']);
    expect(s.scheduler.pending).toBe(false);
  });

  test('a snapshot that fails while another save waits: the waiting one still saves, and flush rejects', async () => {
    let broken = false;
    const s = slowSaves({
      snapshot: (v) => {
        if (broken) throw new Error('editor busy');
        return v;
      },
    });
    await s.type('v1');
    await s.type('v2');
    broken = true;
    s.edit('v3');
    const flushed = watch(s.scheduler.flush());
    broken = false;
    await s.finish();
    await s.finish();
    expect(s.saved).toEqual(['v1', 'v2']);
    expect(flushed.state).toBe('rejected: editor busy');
    const retry = watch(flushPendingSaves()); // v3 is still pending
    await sleep(5);
    await s.finish();
    expect(retry.state).toBe('resolved');
    expect(s.saved).toEqual(['v1', 'v2', 'v3']);
  });

  test('closing the window during a slow rename saves the newest title and then reports it safe', async () => {
    const s = slowSaves();
    for (const title of ['a', 'ab', 'abc', 'abcd']) await s.type(title);
    const closing = watch(settleBeforeClose().then((safe) => expect(safe).toBe(true)));
    await s.finish();
    expect(closing.state).toBe('waiting');
    await s.finish();
    expect(closing.state).toBe('resolved');
    expect(s.saved).toEqual(['a', 'abcd']);
  });

  /** A body editor's scheduler (as in BlockEditor) on a real store whose saves start when released. */
  async function bodyEditor() {
    const profile = newProfile();
    const store = profile.open();
    await store.init();
    const id = await addEntity(store, 'start');
    const versions = new BodyVersions((await store.getEntity(id))!.content);
    let text = 'start';
    const gates: Array<() => void> = [];
    /** Throw away the next answer: the save lands, but the editor is told it failed. */
    const answer = { lost: false };
    const copies: string[] = [];
    let running: Promise<void> = Promise.resolve();
    const save = async (content: string) => {
      const baseVersions = versions.bases(); // as the save starts, like BlockEditor
      await new Promise<void>((resolve) => gates.push(resolve));
      const result = await store.saveContent(id, content, { baseVersions });
      if (result.conflictCopyId) copies.push(result.conflictCopyId);
      if (answer.lost) {
        answer.lost = false;
        throw new Error('answer lost');
      }
      versions.saved(content, result.content);
    };
    const scheduler = new SaveScheduler<string>({
      snapshot: () => {
        const content = textDoc(text);
        versions.took(content);
        return content;
      },
      task: (content) => (running = save(content)),
      delayMs: 0,
      onError: () => {},
      stage: (content) => store.stageEdit({ entityId: id, content, baseVersions: versions.bases() }),
    });
    const type = async (next: string) => {
      text = next;
      scheduler.schedule();
      await sleep(5);
    };
    const finish = async () => {
      const current = running;
      gates.shift()!();
      await current.catch(() => {}); // however long the store takes
      await sleep(5); // the next one has started
    };
    /** Close the app and start it again: staged edits that no save replaced are saved now. */
    const restart = async () => {
      store.close();
      const next = profile.open();
      await next.init();
      const notes = (await next.listEntities()).map((e) => e.plainText);
      next.close();
      return notes;
    };
    return { type, finish, restart, answer, copies, gates };
  }

  test('a body staged while it waited, then undone, does not come back on the next start', async () => {
    const e = await bodyEditor();
    await e.type('A'); // running
    await e.type('A, more'); // waiting
    expect(stagePendingSaves()).toBe(true); // e.g. the tab was hidden
    await e.type('A'); // undone: replaces it, and equals the body being saved
    await e.finish();
    await e.finish();
    expect(e.gates).toHaveLength(0);
    expect(await e.restart()).toEqual(['A']);
  });

  test('a staged body replaced by many newer ones during one save makes no conflict copy on the next start', async () => {
    const e = await bodyEditor();
    await e.type('v0');
    await e.type('staged');
    expect(stagePendingSaves()).toBe(true);
    for (let i = 1; i <= 30; i++) await e.type(`v${i}`);
    await e.finish();
    await e.finish();
    expect(e.gates).toHaveLength(0);
    expect(await e.restart()).toEqual(['v30']);
  });

  test('a save that landed without an answer is not a conflict for the merged one behind it', async () => {
    const e = await bodyEditor();
    await e.type('v1');
    await e.type('v2');
    await e.type('v3');
    e.answer.lost = true;
    await e.finish();
    await e.finish();
    expect(e.copies).toEqual([]);
    expect(await e.restart()).toEqual(['v3']);
  });
});

describe('BodyVersions: what a save was made from', () => {
  const v = contentVersion;

  test('the loaded body, then each saved one; bodies taken but unanswered count too', () => {
    const versions = new BodyVersions('loaded');
    expect(versions.bases()).toEqual([v('loaded')]);
    versions.took('one');
    versions.took('two'); // queued behind 'one', or staged
    expect(versions.bases()).toEqual([v('loaded'), v('one'), v('two')]);
    versions.saved('one', 'one remapped'); // the store rewrote its chips
    expect(versions.bases()).toEqual([v('one remapped'), v('two')]);
    versions.saved('two', 'two');
    expect(versions.bases()).toEqual([v('two')]);
  });

  test('the answer to a body leaves what was taken after it, even the same body again', () => {
    const versions = new BodyVersions('loaded');
    versions.took('A');
    versions.took('A'); // staged, then saved: one body
    versions.took('B');
    versions.took('A'); // B undone
    versions.saved('A', 'A');
    expect(versions.bases()).toEqual([v('A'), v('B')]); // B may be staged: the next save replaces it
    versions.saved('A', 'A');
    expect(versions.bases()).toEqual([v('A')]);
  });

  test('after a conflict, bodies taken before it are discarded until typed again', () => {
    const versions = new BodyVersions('loaded');
    versions.took('mine');
    versions.took('mine, more');
    versions.reset('theirs');
    expect(versions.bases()).toEqual([v('theirs')]);
    expect(versions.isDiscarded('mine, more')).toBe(true);
    expect(versions.isDiscarded('theirs, edited')).toBe(false);
    versions.took('mine, more');
    expect(versions.isDiscarded('mine, more')).toBe(false);
  });
});

describe('Enter at the start of a block keeps its id (T1.3)', () => {
  const fullSchema = getSchema(createEditorExtensions());
  /** A state whose cursor is at `offset` inside the textblock that holds `text`. */
  function stateAt(json: unknown, text: string, offset = 0, to?: number) {
    const doc = fullSchema.nodeFromJSON(json);
    let at = -1;
    doc.descendants((node, pos) => {
      if (at === -1 && node.isTextblock && node.textContent === text) at = pos + 1;
      return at === -1;
    });
    if (at === -1) throw new Error(`no block "${text}"`);
    return EditorState.create({ doc, selection: TextSelection.create(doc, at + offset, at + (to ?? offset)) });
  }
  const shape = (doc: PMNode) => {
    const out: string[] = [];
    doc.descendants((node) => {
      if (node.isTextblock || node.type.name === 'listItem' || node.type.name === 'taskItem') {
        out.push(`${node.type.name}:${node.attrs[BLOCK_ID_ATTR] ?? '-'}:${node.isTextblock ? node.textContent : ''}`);
      }
      return true;
    });
    return out;
  };

  test('a paragraph: an empty paragraph goes in before it, the text keeps its id and the cursor', () => {
    const state = stateAt({ type: 'doc', content: [p('first', 'A'), p('linked', 'B')] }, 'linked');
    const tr = insertBlockBefore(state)!;
    expect(shape(tr.doc)).toEqual(['paragraph:A:first', 'paragraph:-:', 'paragraph:B:linked']);
    expect(tr.selection.$from.parent.attrs[BLOCK_ID_ATTR]).toBe('B');
    expect(tr.selection.$from.parentOffset).toBe(0);
  });

  test('a heading gets an empty paragraph above it', () => {
    const state = stateAt({ type: 'doc', content: [{ type: 'heading', attrs: { level: 2, blockId: 'H' }, content: [{ type: 'text', text: 'Title' }] }] }, 'Title');
    expect(shape(insertBlockBefore(state)!.doc)).toEqual(['paragraph:-:', 'heading:H:Title']);
  });

  test('a list or to-do item gets an empty item before it; the item keeps its id', () => {
    const list = {
      type: 'doc',
      content: [{ type: 'bulletList', attrs: { blockId: 'UL' }, content: [{ type: 'listItem', attrs: { blockId: 'LI' }, content: [p('item', 'LP')] }] }],
    };
    expect(shape(insertBlockBefore(stateAt(list, 'item'))!.doc)).toEqual(['listItem:-:', 'paragraph:-:', 'listItem:LI:', 'paragraph:LP:item']);
    const tasks = {
      type: 'doc',
      content: [{ type: 'taskList', content: [{ type: 'taskItem', attrs: { blockId: 'TI', checked: true }, content: [p('done', 'TP')] }] }],
    };
    const tr = insertBlockBefore(stateAt(tasks, 'done'))!;
    expect(shape(tr.doc)).toEqual(['taskItem:-:', 'paragraph:-:', 'taskItem:TI:', 'paragraph:TP:done']);
    expect(tr.doc.firstChild!.firstChild!.attrs.checked).toBe(false); // the new item isn't done
  });

  test('a quoted paragraph gets an empty paragraph inside the quote', () => {
    const quote = { type: 'doc', content: [{ type: 'blockquote', content: [p('quoted', 'Q')] }] };
    expect(shape(insertBlockBefore(stateAt(quote, 'quoted'))!.doc)).toEqual(['paragraph:-:', 'paragraph:Q:quoted']);
    expect(insertBlockBefore(stateAt(quote, 'quoted'))!.doc.firstChild!.childCount).toBe(2);
  });

  test('otherwise Enter does what it always did: mid-text, an empty block, a selection, a code block', () => {
    const doc = { type: 'doc', content: [p('text', 'A'), p('', 'E'), { type: 'codeBlock', content: [{ type: 'text', text: 'code' }] }] };
    expect(insertBlockBefore(stateAt(doc, 'text', 2))).toBeNull();
    expect(insertBlockBefore(stateAt(doc, '', 0))).toBeNull();
    expect(insertBlockBefore(stateAt(doc, 'text', 0, 2))).toBeNull();
    expect(insertBlockBefore(stateAt(doc, 'code', 0))).toBeNull();
  });

  test('findBlockPos finds a block at any depth (first of duplicates), or null', () => {
    const doc = fullSchema.nodeFromJSON({
      type: 'doc',
      content: [p('one', 'D'), { type: 'bulletList', content: [{ type: 'listItem', attrs: { blockId: 'LI' }, content: [p('item', 'LP')] }] }, p('two', 'D')],
    });
    expect(findBlockPos(doc, 'D')).toBe(0);
    expect(doc.nodeAt(findBlockPos(doc, 'LI')!)!.type.name).toBe('listItem');
    expect(doc.nodeAt(findBlockPos(doc, 'LP')!)!.textContent).toBe('item');
    expect(findBlockPos(doc, 'GONE')).toBeNull();
  });
});
