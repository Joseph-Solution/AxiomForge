// What a body save in one window must not lose, on BlockEditor's own wiring (src/editor/BlockEditor.tsx).
// React's hooks, Tiptap's editor and the app's store are stood in for, and put back afterwards; the
// ProseMirror state, the save pipeline and the store are the real ones.

import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { history, undoDepth } from '@tiptap/pm/history';
import { Schema } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import * as tiptap from '@tiptap/react';
import * as react from 'react';
import { chipNode, textDoc, textNode } from '../src/core/tiptap';
import * as appStore from '../src/store';
import type { IndexedDbStore } from '../src/store/indexedDbStore';
import { addEntity, newProfile } from './helpers';

const real = { react: { ...react }, tiptap: { ...tiptap }, store: { ...appStore } };

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*' },
    text: { group: 'inline' },
    relationLink: {
      group: 'inline',
      inline: true,
      atom: true,
      attrs: { relationId: {}, targetId: {}, targetBlockId: { default: null }, alias: { default: null } },
    },
  },
});

/** The body as this editor would write it, so that opening it saves nothing. */
const asWritten = (content: string) => JSON.stringify(schema.nodeFromJSON(JSON.parse(content)).toJSON());
const textOf = (content: string) => schema.nodeFromJSON(JSON.parse(content)).textContent;

let store: IndexedDbStore;
// The stand-in editor the next mount gets, and what BlockEditor gave useEditor to hear of its changes.
let next: unknown;
let onUpdate: (event: { transaction: Transaction }) => void;
let cleanups: (() => void)[] = [];
const closers: (() => void)[] = [];

let BlockEditor: (props: Record<string, unknown>) => unknown;
let saves: typeof import('../src/editor/saveScheduler');
let openEditors: typeof import('../src/editor/openEditors');

beforeAll(async () => {
  const runEffect = (effect: () => unknown) => {
    const cleanup = effect();
    if (typeof cleanup === 'function') cleanups.push(cleanup as () => void);
  };
  mock.module('react', () => ({
    ...real.react,
    memo: (component: unknown) => component,
    useRef: (current: unknown) => ({ current }),
    useState: (value: unknown) => [typeof value === 'function' ? value() : value, () => {}],
    useMemo: (make: () => unknown) => make(),
    useCallback: (callback: unknown) => callback,
    useEffect: runEffect,
    useLayoutEffect: runEffect,
  }));
  mock.module('@tiptap/react', () => ({
    ...real.tiptap,
    useEditor: (options: { onUpdate: typeof onUpdate }) => {
      onUpdate = options.onUpdate;
      return next;
    },
  }));
  mock.module('../src/store/index', () => ({
    ...real.store,
    graphStore: new Proxy({}, {
      get: (_target, key) => {
        const value = store[key as keyof IndexedDbStore] as unknown;
        return typeof value === 'function' ? value.bind(store) : value;
      },
    }),
  }));
  ({ BlockEditor } = (await import('../src/editor/BlockEditor')) as unknown as { BlockEditor: typeof BlockEditor });
  saves = await import('../src/editor/saveScheduler');
  openEditors = await import('../src/editor/openEditors');
});

afterAll(() => {
  mock.module('react', () => real.react);
  mock.module('@tiptap/react', () => real.tiptap);
  mock.module('../src/store/index', () => real.store);
});

afterEach(async () => {
  closers.splice(0).forEach((close) => close());
  await saves.flushPendingSaves();
});

/** A BlockEditor on this note, holding `loaded`. */
function mount(entityId: string, loaded: string) {
  const listeners = new Set<(event: unknown) => void>();
  const editor = {
    state: EditorState.create({ doc: schema.nodeFromJSON(JSON.parse(loaded)), plugins: [history()] }),
    schema,
    isDestroyed: false,
    getJSON: () => editor.state.doc.toJSON(),
    setEditable: () => {},
    on: (_event: string, listener: (event: unknown) => void) => void listeners.add(listener),
    off: (_event: string, listener: (event: unknown) => void) => void listeners.delete(listener),
    view: {
      dom: {},
      hasFocus: () => false,
      dispatch: (transaction: Transaction) => {
        editor.state = editor.state.apply(transaction);
        listeners.forEach((listener) => listener({ transaction, appendedTransactions: [] }));
        if (transaction.docChanged) onUpdate({ transaction });
      },
    },
  };
  next = editor;
  cleanups = [];
  BlockEditor({ entityId, initialContent: loaded, compact: true, recreateAs: () => ({}), onError: () => {} });
  const mine = cleanups;
  const close = () => {
    mine.splice(0).forEach((cleanup) => cleanup());
    editor.isDestroyed = true;
  };
  closers.push(close);
  return {
    close,
    canUndo: () => undoDepth(editor.state) > 0,
    type: (text: string) => editor.view.dispatch(editor.state.tr.insertText(text, editor.state.doc.content.size - 1)),
    shown: () => editor.state.doc.textContent,
  };
}

/** Holds whoever calls pass() until open(); `reached` resolves at the first such call. */
function gate() {
  const reached = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    open: () => opened.resolve(),
    pass: () => {
      reached.resolve();
      return opened.promise;
    },
  };
}

async function start() {
  const profile = newProfile();
  store = profile.open();
  await store.init();
  const note = async (title: string, content: string) => {
    const id = await addEntity(store, title, { title });
    await store.saveContent(id, content);
    return id;
  };
  const copies = async (source = store) =>
    (await source.listEntities()).filter((e) => e.title?.endsWith('(conflict copy)')).map((e) => textOf(e.content));
  const body = async (id: string, source = store) => textOf((await source.getEntity(id))!.content);
  return { profile, note, copies, body };
}

/**
 * A note with a plain link, and a change to the graph that removes the link, held before it writes: an
 * editor opened now reads the body from before, and is shown the changed one once the change is done.
 */
async function duringAChange() {
  const s = await start();
  const target = await s.note('Target', asWritten(textDoc('')));
  const id = await addEntity(store, 'Note', { title: 'Note' });
  const link = await store.createBinaryLink(id, target, { id: 'link' });
  const loaded = asWritten(textDoc([textNode('start '), chipNode(link.id, target)]));
  await store.saveContent(id, loaded);
  const writing = gate();
  const changed = openEditors.changeBodies(store, async () => {
    await writing.pass();
    await store.removeLink(link.id);
  });
  await writing.reached;
  return { ...s, id, loaded, finishChange: () => (writing.open(), changed) };
}

describe('a refresh from the store never replaces an editor whose save is under way', () => {
  for (const more of ['', ' B']) {
    test(`the note opened and typed in during a change, its refresh after the save was sent${more ? ', typed on after it' : ''}: the typing is kept in a conflict copy`, async () => {
      const s = await duringAChange();
      const ui = mount(s.id, s.loaded);
      const [refresh, answer] = [gate(), gate()];
      const read = store.getEntity.bind(store);
      store.getEntity = async (id) => {
        if (id === s.id) await refresh.pass();
        return read(id);
      };
      const save = store.saveContent.bind(store);
      store.saveContent = async (...args) => {
        const result = await save(...args);
        if (result.conflictCopyId) await answer.pass();
        return result;
      };
      ui.type(' A');
      const changed = s.finishChange();
      await refresh.reached;
      const sent = saves.flushPendingSaves();
      await answer.reached;
      refresh.open();
      await changed;
      if (more) ui.type(more);
      answer.open();
      await sent;
      await saves.flushPendingSaves();
      expect(await s.copies()).toEqual([`start  A${more}`]);
      expect([await s.body(s.id), ui.shown()]).toEqual(['start ', 'start ']);
    });
  }

  test('a note the change doesn’t touch, read before its running save landed: the typing stays', async () => {
    const s = await duringAChange();
    const other = await s.note('Other', asWritten(textDoc('other')));
    const ui = mount(other, asWritten(textDoc('other')));
    const landing = gate();
    const save = store.saveContent.bind(store);
    store.saveContent = async (...args) => {
      await landing.pass();
      return save(...args);
    };
    ui.type(' A');
    const sent = saves.flushPendingSaves();
    await landing.reached;
    await s.finishChange(); // reads `other` as it was
    landing.open();
    await sent;
    ui.type(' B');
    await saves.flushPendingSaves();
    expect([await s.body(other), ui.shown()]).toEqual(['other A B', 'other A B']);
    expect(await s.copies()).toEqual([]);
  });
});

describe('text discarded at the switch to the stored note is never staged for it', () => {
  for (const queued of [false, true]) {
    test(`the page hidden just after the switch${queued ? ', another save waiting' : ''}: the next start keeps the newer note`, async () => {
      const s = await start();
      const loaded = asWritten(textDoc('start'));
      const id = await s.note('Note', loaded);
      const ui = mount(id, loaded);
      await store.saveContent(id, asWritten(textDoc('newer'))); // the editor didn't see this one
      const [answer, notice] = [gate(), gate()];
      const save = store.saveContent.bind(store);
      store.saveContent = async (...args) => {
        const result = await save(...args);
        if (queued && result.conflictCopyId) await answer.pass();
        return result;
      };
      const read = store.getEntity.bind(store);
      store.getEntity = async (entityId) => {
        if (entityId !== id) await notice.pass(); // the notice looks up the copy, after the switch
        return read(entityId);
      };
      ui.type(' A');
      const sent = [saves.flushPendingSaves()];
      if (queued) {
        await answer.reached;
        ui.type(' B');
        sent.push(saves.flushPendingSaves()); // waits behind the running one
        answer.open();
      }
      await notice.reached;
      expect(ui.shown()).toBe('newer');
      // As the page does when it is hidden (flushSavesOnPageExit).
      expect(saves.stagePendingSaves()).toBe(true);
      sent.push(saves.flushPendingSaves());
      notice.open();
      await Promise.all(sent);

      const restarted = s.profile.open();
      await restarted.init();
      expect(await s.body(id, restarted)).toBe('newer');
      expect(await s.copies(restarted)).toEqual([queued ? 'start A B' : 'start A']);
    });
  }
});

describe('after a save conflict no open editor has anything to undo', () => {
  for (const closed of [false, true]) {
    test(`the editor that had the conflict ${closed ? 'closed meanwhile' : 'still open'}`, async () => {
      const s = await start();
      const loaded = asWritten(textDoc('start'));
      const otherId = await s.note('Other', asWritten(textDoc('other')));
      const id = await s.note('Note', loaded);
      const other = mount(otherId, asWritten(textDoc('other')));
      const ui = mount(id, loaded);
      other.type(' A');
      await saves.flushPendingSaves();
      expect(other.canUndo()).toBe(true);
      await store.saveContent(id, asWritten(textDoc('newer'))); // the editor didn't see this one
      const answer = gate();
      const save = store.saveContent.bind(store);
      store.saveContent = async (...args) => {
        const result = await save(...args);
        if (result.conflictCopyId) await answer.pass();
        return result;
      };
      ui.type(' B');
      const sent = saves.flushPendingSaves();
      await answer.reached;
      if (closed) ui.close();
      answer.open();
      await sent;
      expect(await s.copies()).toEqual(['start B']);
      expect(other.canUndo()).toBe(false);
      if (!closed) expect(ui.canUndo()).toBe(false);
    });
  }
});
