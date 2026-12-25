// The Inspector's undo steps (src/inspector/memberSteps.ts, docs/architecture/undo.md), on a real
// store and through the window's history: a removed member, an added one, a swapped one, a renamed role, a removed link.

import { describe, expect, test } from 'bun:test';
import { chipNode, extractChips, textDoc, textNode } from '../src/core/tiptap';
import { addedMemberStep, removedLinkStep, removedMemberStep, renamedRoleStep, swappedMemberStep } from '../src/inspector/memberSteps';
import { UndoHistory } from '../src/ui/undoHistory';
import { addEntity, newStore, typeLink } from './helpers';

const names = async (store: Awaited<ReturnType<typeof newStore>>, relationId: string) =>
  (await store.getRelationRoles(relationId)).map((r) => `${r.roleName}:${r.targetId}`);

describe('Inspector undo steps (T1.10 part 2)', () => {
  test('a removed member: undo puts the same slot back, redo removes it, both again', async () => {
    const store = await newStore();
    const [a, b] = [await addEntity(store, 'A'), await addEntity(store, 'B')];
    const rel = await store.createRelation({ title: 'R', roles: [{ targetId: a, roleName: 'cause' }, { targetId: b, roleName: 'effect' }] });
    const [, effect] = await store.getRelationRoles(rel.id);
    const history = new UndoHistory();
    const done = store.unlinkRole(effect.id);
    history.record(removedMemberStep(store, effect, done, 'B'), done);
    for (let i = 0; i < 2; i++) {
      expect((await history.undo()).kind).toBe('done');
      expect((await store.getRelationRoles(rel.id)).map((r) => r.id)).toContain(effect.id);
      expect((await history.redo()).kind).toBe('done');
      expect(await names(store, rel.id)).toEqual([`cause:${a}`]);
    }
  });

  test('removing the last member auto-deletes the relation; undo brings both back, redo removes both', async () => {
    const store = await newStore();
    const a = await addEntity(store, 'A');
    const rel = await store.createRelation({ roles: [{ targetId: a, roleName: 'member' }] });
    const [slot] = await store.getRelationRoles(rel.id);
    const history = new UndoHistory();
    {
      const done = store.unlinkRole(slot.id);
      history.record(removedMemberStep(store, slot, done, 'A'), done);
    }
    await history.undo();
    expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
    expect(await names(store, rel.id)).toEqual([`member:${a}`]);
    await history.redo();
    expect((await store.getEntity(rel.id))!.deletedAt).not.toBeNull();
  });

  test('a removed member put back after the relation went to the Trash: refused, the Trash left alone', async () => {
    const store = await newStore();
    const a = await addEntity(store, 'A');
    const rel = await store.createRelation({ title: 'kept', roles: [{ targetId: a, roleName: 'member' }] });
    const [slot] = await store.getRelationRoles(rel.id);
    const history = new UndoHistory();
    {
      const done = store.unlinkRole(slot.id);
      history.record(removedMemberStep(store, slot, done, 'A'), done);
    }
    await store.deleteEntity(rel.id);
    expect((await history.undo()).kind).toBe('refused');
    expect((await store.getEntity(rel.id))!.deletedAt).not.toBeNull();
    expect(history.nextUndo()).toBeNull();
  });

  test('a member renamed then removed before the Inspector reloads: undo puts it back under its new name', async () => {
    const store = await newStore();
    const [a, b] = [await addEntity(store, 'A'), await addEntity(store, 'B')];
    const rel = await store.createRelation({ title: 'R', roles: [{ targetId: a, roleName: 'cause' }, { targetId: b, roleName: 'effect' }] });
    const [cause] = await store.getRelationRoles(rel.id); // what the Inspector shows: "cause"
    await store.patchRole(cause.id, { roleName: 'reason' }); // renamed; not reloaded yet
    const history = new UndoHistory();
    const done = store.unlinkRole(cause.id);
    history.record(removedMemberStep(store, cause, done, 'A'), done);
    await history.undo();
    expect(await names(store, rel.id)).toEqual([`reason:${a}`, `effect:${b}`]);
    expect((await history.redo()).kind).toBe('done');
    expect(await names(store, rel.id)).toEqual([`effect:${b}`]);
  });

  test('an added member with a new note: undo leaves the relation as it was and trashes the note; redo, same ids', async () => {
    const store = await newStore();
    const rel = await store.createRelation({});
    const noteId = 'new-note';
    const slot = { id: 'slot-1', relationId: rel.id, targetId: noteId, targetBlockId: null, roleName: 'member' };
    const history = new UndoHistory();
    const done = store.linkRole({ ...slot, newTarget: { title: 'Fresh' } });
    history.record(addedMemberStep(store, slot, 'Fresh', noteId), done);
    expect((await history.undo()).kind).toBe('done');
    expect((await store.getEntity(rel.id))!.deletedAt).toBeNull(); // not auto-deleted: it had no member before either
    expect(await store.getRelationRoles(rel.id)).toEqual([]);
    expect((await store.getEntity(noteId))!.deletedAt).not.toBeNull();
    expect((await history.redo()).kind).toBe('done');
    expect((await store.getRelationRoles(rel.id)).map((r) => r.id)).toEqual(['slot-1']);
    expect((await store.getEntity(noteId))!.deletedAt).toBeNull();
    expect((await store.getEntity(noteId))!.title).toBe('Fresh');
  });

  test('an added member undone after its note was restored elsewhere: the slot decides, the note is left as it is', async () => {
    const store = await newStore();
    const b = await addEntity(store, 'B');
    const rel = await store.createRelation({ title: 'R' });
    const slot = { id: 'slot-1', relationId: rel.id, targetId: b, targetBlockId: null, roleName: 'member' };
    const history = new UndoHistory();
    history.record(addedMemberStep(store, slot, 'B', b), store.linkRole(slot)); // b stands in for a made note
    await store.deleteEntity(b); // the note went to the Trash meanwhile
    expect((await history.undo()).kind).toBe('done'); // the slot came off; the note's delete is not redone
    expect(await store.getRelationRoles(rel.id)).toEqual([]);
    // Redo, after the note was deleted for good: refused, nothing written.
    await store.purgeEntities([b]);
    expect((await history.redo()).kind).toBe('refused');
    expect(await store.getRelationRoles(rel.id)).toEqual([]);
  });

  test('a renamed role: undo and redo rename it back and forth; a rename elsewhere meanwhile is kept', async () => {
    const store = await newStore();
    const [a, b] = [await addEntity(store, 'A'), await addEntity(store, 'B')];
    const link = await typeLink(store, a, b);
    const target = (await store.getRelationRoles(link.id)).find((r) => r.targetId === b)!;
    const history = new UndoHistory();
    history.record(renamedRoleStep(store, target, 'target', 'cites'), store.patchRole(target.id, { roleName: 'cites' }));
    await history.undo();
    expect(await names(store, link.id)).toContain(`target:${b}`);
    expect((await store.getEntity(link.id))!.linkOrigin).toBe('explicit'); // the upgrade is one-way
    await history.redo();
    expect(await names(store, link.id)).toContain(`cites:${b}`);
    await store.patchRole(target.id, { roleName: 'quotes' });
    expect((await history.undo()).kind).toBe('refused');
    expect(await names(store, link.id)).toContain(`quotes:${b}`);
  });

  const now = (write: () => Promise<void>) => write();
  /** A reads "see [[B]]". */
  const linked = async () => {
    const store = await newStore();
    const [a, b] = [await addEntity(store, 'A', { title: 'A' }), await addEntity(store, 'B', { title: 'B' })];
    const rel = await store.createBinaryLink(a, b);
    await store.saveContent(a, textDoc([textNode('see '), chipNode(rel.id, b)]));
    const look = async () => {
      const { content, plainText } = (await store.getEntity(a))!;
      return [plainText ?? '', extractChips(content)[0]?.targetId ?? ''];
    };
    return { store, a, b, rel, look, history: new UndoHistory() };
  };

  test('a member swapped for a new note: undo swaps back and trashes the note, redo brings it back, twice', async () => {
    const { store, a, b, rel, look, history } = await linked();
    const role = (await store.getRelationRoles(rel.id))[1];
    const to = { targetId: 'made', targetBlockId: null, newTarget: { title: 'Made' } };
    const done = store.swapMember(role.id, to);
    const step = swappedMemberStep(store, role, to, done, { from: 'B', to: 'Made' }, now);
    history.record(step, done);
    await done;
    expect(step.inNotes).toEqual([a]);
    for (let i = 0; i < 2; i++) {
      expect(await look()).toEqual(['see Made', 'made']);
      expect((await history.undo()).kind).toBe('done');
      expect(await look()).toEqual(['see B', b]);
      expect((await store.getEntity('made'))!.deletedAt).not.toBeNull();
      expect((await history.redo()).kind).toBe('done');
      expect((await store.getEntity('made'))!.deletedAt).toBeNull();
    }
    await store.swapMember(role.id, { targetId: a }); // in another window
    expect((await history.undo()).kind).toBe('refused');
    expect(await look()).toEqual(['see A', a]);
  });

  test('a removed link: undo and redo take the chip and the link together, twice', async () => {
    const { store, a, b, rel, look, history } = await linked();
    const removal = store.removeLink(rel.id);
    const step = removedLinkStep(store, await store.getRelationRoles(rel.id), removal, 'A → B', now);
    history.record(step, removal);
    await removal;
    expect(step.inNotes).toEqual([a]);
    for (let i = 0; i < 2; i++) {
      expect(await look()).toEqual(['see', '']);
      expect((await store.getEntity(rel.id))!.deletedAt).not.toBeNull();
      expect((await history.undo()).kind).toBe('done');
      expect(await look()).toEqual(['see B', b]);
      expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
      expect((await history.redo()).kind).toBe('done');
    }
  });
});
