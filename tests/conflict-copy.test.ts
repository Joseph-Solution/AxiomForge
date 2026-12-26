// What is typed while a conflict copy is saved ends up in the copy (src/editor/conflictCopy.ts).

import { describe, expect, test } from 'bun:test';
import { chipNode, textDoc, textNode } from '../src/core/tiptap';
import { BodyVersions } from '../src/editor/bodyVersions';
import { ConflictCopy } from '../src/editor/conflictCopy';
import { SaveScheduler, stagePendingSaves } from '../src/editor/saveScheduler';
import type { IndexedDbStore } from '../src/store/indexedDbStore';
import { addEntity, newProfile } from './helpers';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** BlockEditor's save wiring on a real store, with a string for the editor. */
function openEditor(store: IndexedDbStore, id: string, loaded: string) {
  const versions = new BodyVersions(loaded);
  let text = loaded;
  let taken = loaded;
  let closed = false;
  /** Runs while the store's `n`th save from here is under way. */
  const hooks = { during: (_n: number): unknown => undefined, writes: 0 };
  const save = store.saveContent.bind(store);
  store.saveContent = async (...args) => {
    await hooks.during(++hooks.writes);
    return save(...args);
  };
  const conflict = new ConflictCopy(
    store,
    () => (closed ? taken : text),
    (stored) => {
      text = stored;
      versions.reset(stored);
    },
  );
  const scheduler = new SaveScheduler<string>({
    snapshot: () => {
      versions.took(text);
      return (taken = text);
    },
    task: async (content) => {
      if (conflict.id) return void (await conflict.fill());
      if (versions.isDiscarded(content)) return;
      const result = await store.saveContent(id, content, { baseVersions: versions.bases() });
      if (!result.conflictCopyId) return versions.saved(content, result.content);
      conflict.made(result.conflictCopyId, content, result.content);
      await conflict.fill();
    },
    delayMs: 0,
    onError: () => {},
    stage: (content) => store.stageEdit({ entityId: id, content, baseVersions: versions.bases() }),
  });
  const type = (next: string) => {
    text = next;
    scheduler.schedule();
  };
  const close = () => {
    void scheduler.flush().catch(() => {});
    closed = true;
  };
  return { type, close, hooks, flush: () => scheduler.flush(), shown: () => text };
}

/** An editor whose note another window has saved since it loaded: its next save is stale. */
async function staleEditor(loaded = textDoc('start'), theirs = textDoc('theirs')) {
  const profile = newProfile();
  const store = profile.open();
  const other = profile.open();
  await store.init();
  await other.init();
  const id = await addEntity(store, 'start', { content: loaded });
  const editor = openEditor(store, id, loaded);
  await other.saveContent(id, theirs);
  const bodyOf = async (entityId: string) => (await other.getEntity(entityId))!.content;
  const copies = async () => (await other.listEntities()).filter((e) => e.title?.endsWith('(conflict copy)'));
  const copyBodies = async () => Promise.all((await copies()).map((e) => bodyOf(e.id)));
  return { profile, store, other, id, editor, bodyOf, copies, copyBodies };
}

describe('a conflict copy gets what is typed while it is saved', () => {
  test('typing on through several writes, its save waiting or not yet due: one copy with the last text', async () => {
    const s = await staleEditor();
    s.editor.hooks.during = async (n) => {
      if (n > 8) return;
      s.editor.type(textDoc(`mine ${n}`));
      if (n % 2 === 0) await sleep(5); // the debounce fires: a newer save waits behind this one
    };
    s.editor.type(textDoc('mine'));
    await s.editor.flush();
    await sleep(20);
    await s.editor.flush();
    expect(s.editor.hooks.writes).toBe(9); // ends with the typing: the stale save and one for each change
    expect(await s.copyBodies()).toEqual([textDoc('mine 8')]);
    expect(s.editor.shown()).toBe(textDoc('theirs'));
    expect(await s.bodyOf(s.id)).toBe(textDoc('theirs'));
  });

  test('closed during the first save: the copy has what was typed before closing', async () => {
    const s = await staleEditor();
    s.editor.hooks.during = (n) => {
      if (n !== 1) return;
      s.editor.type(textDoc('mine, more'));
      s.editor.close();
    };
    s.editor.type(textDoc('mine'));
    await s.editor.flush();
    await sleep(20);
    expect(await s.copyBodies()).toEqual([textDoc('mine, more')]);
  });

  for (const purged of [false, true]) {
    test(`a copy write that fails keeps the text, and the retry writes the same copy${purged ? ', purged meanwhile' : ''}`, async () => {
      const s = await staleEditor();
      let full = true;
      s.editor.hooks.during = (n) => {
        if (n === 1) s.editor.type(textDoc('mine, more'));
        else if (full) throw new Error('the disk is full'); // the stale save lands, the copy's next writes don't
      };
      s.editor.type(textDoc('mine'));
      await expect(s.editor.flush()).rejects.toThrow('the disk is full');
      await sleep(20);
      expect(s.editor.shown()).toBe(textDoc('mine, more'));
      full = false;
      if (purged) {
        const [copy] = await s.copies();
        await s.other.deleteEntity(copy.id);
        await s.other.purgeEntities([copy.id]);
      }
      await s.editor.flush();
      const bodies = (await s.other.exportGraph()).entities.filter((e) => e.kind === 'note' && e.id !== s.id);
      expect(bodies.map((e) => e.content)).toEqual([textDoc('mine, more')]);
      expect(s.editor.shown()).toBe(textDoc('theirs'));
      expect(await s.bodyOf(s.id)).toBe(textDoc('theirs'));
    });
  }

  test('the app closed while the copy is written: what was typed is kept, though another tab edits the copy', async () => {
    const s = await staleEditor();
    const held = Promise.withResolvers<void>();
    s.editor.hooks.during = async (n) => {
      if (n === 1) s.editor.type(textDoc('mine, more'));
      if (n !== 2) return;
      s.editor.type(textDoc('mine, more, last'));
      expect(stagePendingSaves()).toBe(true); // as the page goes
      await held.promise;
    };
    s.editor.type(textDoc('mine'));
    const saving = s.editor.flush();
    await sleep(30);
    const [copy] = await s.copies();
    await s.other.saveContent(copy.id, textDoc('edited in another tab'));
    const next = s.profile.open();
    await next.init(); // the staged text, made from a body no longer stored, becomes a copy of its own
    expect((await s.copyBodies()).sort()).toEqual([textDoc('edited in another tab'), textDoc('mine, more, last')]);
    held.resolve();
    await saving;
    await sleep(20);
    await s.editor.flush();
  });

  test('a second conflict meanwhile, or two editors at once: each text is in a copy of its own', async () => {
    const s = await staleEditor();
    const tab = s.profile.open();
    await tab.init();
    const second = openEditor(tab, s.id, textDoc('start'));
    s.editor.hooks.during = async (n) => {
      if (n === 1) s.editor.type(textDoc('mine, more'));
      if (n !== 2) return;
      s.editor.type(textDoc('mine, more, last'));
      await s.other.saveContent(s.id, textDoc('theirs, again'));
      second.type(textDoc('second'));
      await second.flush();
    };
    s.editor.type(textDoc('mine'));
    await s.editor.flush();
    s.editor.type(textDoc('on the old note')); // shown before the second change: stale again
    await s.editor.flush();
    expect((await s.copyBodies()).sort()).toEqual([textDoc('mine, more, last'), textDoc('on the old note'), textDoc('second')].sort());
    expect(await s.bodyOf(s.id)).toBe(textDoc('theirs, again'));
  });

  test('nothing waits between the last look at the text and showing the stored note', async () => {
    const order: string[] = [];
    const conflict = new ConflictCopy(
      { saveContent: () => Promise.reject(new Error('nothing to write')) },
      () => {
        setTimeout(() => order.push('a key press'), 0); // the first chance to type after this look
        return 'mine';
      },
      () => order.push('shown'),
    );
    conflict.made('copy', 'mine', 'theirs');
    await conflict.fill();
    await sleep(5);
    expect(order).toEqual(['shown', 'a key press']);
  });

  test('the copy’s links open the same note, and the original note’s links stay as they were', async () => {
    const s = await staleEditor();
    const target = await addEntity(s.other, 'Target');
    const rel = 'the-link';
    const body = (text: string) => textDoc([textNode(text), chipNode(rel, target)]);
    await s.store.createBinaryLink(s.id, target, { id: rel });
    await s.other.saveContent(s.id, body('theirs '));
    const before = (await s.other.exportGraph()).roles.filter((r) => r.relationId === rel);
    s.editor.hooks.during = (n) => void (n < 4 && s.editor.type(body(`mine ${n} `)));
    s.editor.type(body('mine '));
    await s.editor.flush();
    const [copy] = await s.copies();
    const graph = await s.other.exportGraph();
    expect(copy.content).toContain('mine 3 ');
    const chips = JSON.parse(copy.content).content[0].content.filter((c: { type: string }) => c.type === 'relationLink');
    const link = graph.entities.find((e) => e.id === chips[0].attrs.relationId)!;
    expect(link).toMatchObject({ hostId: copy.id, deletedAt: null });
    expect(graph.roles.filter((r) => r.relationId === link.id).map((r) => r.targetId).sort()).toEqual([copy.id, target].sort());
    expect(graph.entities.filter((e) => e.hostId === copy.id && !e.deletedAt)).toHaveLength(1);
    expect(graph.roles.filter((r) => r.relationId === rel)).toEqual(before);
    expect(graph.entities.find((e) => e.id === rel)!.deletedAt).toBeNull();
  });
});
