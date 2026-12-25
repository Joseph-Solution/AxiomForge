// E3: the same observer surrounds generated writes, the other window, and UI history steps.
import { describe, expect, test } from 'bun:test';
import { placementStep } from '../src/canvas/placementSteps';
import { takeBlocks } from '../src/core/blockMove';
import { newId } from '../src/core/id';
import { blockNode, chipNode, docOf, extractChips, parseContent, textDoc } from '../src/core/tiptap';
import { contentVersion } from '../src/core/version';
import { addedMemberStep, removedLinkStep, removedMemberStep, renamedRoleStep, swappedMemberStep } from '../src/inspector/memberSteps';
import { FolderError, MemberError, StateChangedError, type SaveContentOptions } from '../src/store/interface';
import { blockMoveStep } from '../src/ui/blockMoveSteps';
import { activatedStep, deletedStep, pinnedStep } from '../src/ui/entitySteps';
import { createdFolderStep, deletedFolderStep, movedStep, renamedFolderStep } from '../src/ui/folderSteps';
import { UndoHistory, type UndoOutcome, type UndoStep } from '../src/ui/undoHistory';
import { failWrite } from './helpers';
import { randomPicker } from './randomBodies';
import { checkSaveReceipt, invariants, snapshot, type CheckBoard, type Transition } from './sequenceInvariants';
import type { StoreHarness, StoreUnderTest } from './storeContract';

const words = { label: 'E3', what: 'E3' };
type Effects = { undo?: Transition; redo?: Transition };

async function runner(harness: StoreHarness, board: CheckBoard, store: StoreUnderTest, other: StoreUnderTest) {
  const history = new UndoHistory();
  const trace: string[] = [];
  const check = invariants(harness, board);
  const effects = new WeakMap<UndoStep, Effects>();
  const record = (step: UndoStep, effect: Effects = {}) => {
    effects.set(step, effect);
    history.record(step);
  };
  await store.init();
  await other.init();
  let current = await snapshot(store);
  async function run<T>(name: string, write: () => Promise<T>, change: Transition = {}) {
    trace.push(name);
    const result = await write();
    const after = await snapshot(store);
    await check(store, current, after, change, trace.length, trace.length % 25 === 0);
    current = after;
    return result;
  }
  async function save(name: string, id: string, content: string, options?: SaveContentOptions) {
    const saved = await run(name, () => store.saveContent(id, content, options));
    checkSaveReceipt(current, id, saved);
    return saved;
  }
  function refuse(name: string, write: () => Promise<unknown>, error: typeof FolderError | typeof StateChangedError) {
    return run(name, async () => {
      await expect(write()).rejects.toBeInstanceOf(error);
    }, { unchanged: name });
  }
  async function travel(direction: 'undo' | 'redo', expected?: UndoOutcome['kind']) {
    const change: Transition = {};
    const result = await run(direction, async () => {
      const outcome = await history[direction]();
      if (outcome.kind === 'done') Object.assign(change, effects.get(outcome.step)?.[direction]);
      if (outcome.kind === 'failed' || outcome.kind === 'refused') change.unchanged = outcome.kind + ' ' + direction;
      return outcome;
    }, change);
    if (result.kind === 'failed') {
      if (expected !== 'failed') throw result.error;
      expect(result.error).toMatchObject({ message: 'the disk is full' });
    }
    if (expected) expect(result.kind).toBe(expected);
  }
  const activate = (id: string) => record(activatedStep(store, [id], words), { undo: { deleting: [id] } });
  async function note(title: string, folderId?: string) {
    const { id } = await run('createNote ' + title + (folderId ? ' in folder' : ''), () => store.createNote({ title, folderId }));
    activate(id);
    return id;
  }
  async function add(relationId: string, targetId = newId(), made = true, targetBlockId?: string, faulty = false) {
    const slot = { id: newId(), relationId, targetId, roleName: 'member', targetBlockId };
    await run('linkRole ' + (made ? 'newTarget' : 'existing'), () =>
      store.linkRole(made ? { ...slot, newTarget: { title: 'Added' } } : slot));
    const step = addedMemberStep(store, slot, 'Added', made ? targetId : null);
    if (faulty) {
      // Deliberately split E1's write. The first half commits before the second refuses.
      step.redo = async () => {
        await store.restoreEntity(targetId);
        await store.linkRole({ ...slot, undoing: true });
      };
    }
    record(step, { undo: { undoAdd: slot.id, deleting: made ? [targetId] : [] } });
    return slot;
  }
  async function finish() {
    if (trace.length % 25) await check(store, current, current, {}, trace.length, true);
  }
  return { trace, store, other, history, run, save, refuse, travel, record, note, activate, add, finish, state: () => current };
}

type Runner = Awaited<ReturnType<typeof runner>>;

export function describeRandomSequences(harness: StoreHarness, board: CheckBoard) {
  async function sequence(seed: string, scenario: (r: Runner) => Promise<void>) {
    const profile = harness.newProfile();
    const store = profile.open();
    let other: StoreUnderTest | undefined;
    let r: Runner | undefined;
    try {
      other = profile.open();
      r = await runner(harness, board, store, other);
      await scenario(r);
      await r.finish();
    } catch (error) {
      const trace = r?.trace ?? [];
      throw new Error(harness.name + ' seed ' + seed + ' step ' + trace.length + '\n' +
        trace.map((name, i) => (i + 1) + ' ' + name).join(' → ') + '\n' + String(error), { cause: error });
    } finally {
      other?.close();
      store.close();
    }
  }

  describe('E3 sequences', () => {
    for (const seed of [17, 25, 61, 126, 3111, 20261223]) {
      test('seed ' + seed, () => sequence(String(seed), r => generate(r, seed)));
    }
    for (const conflict of ['deleted relation', 'occupied slot', 'disk full'] as const) {
      test('E1 ' + conflict, () => sequence('E1-' + conflict, r => memberRedo(r, conflict)));
    }
    test('checker rejects a two-write redo that restores the target before refusal', async () => {
      await expect(sequence('fault', r => memberRedo(r, 'deleted relation', true)))
        .rejects.toThrow(/seed fault step 5[\s\S]*atomicity violation after refused redo/);
    });
    test('chip-only promotion survives host removal and endpoint loss', () => sequence('chips', chipScenario));
    test('post-prune unresolved receipt', () => sequence('prune', async r => {
      const host = await r.note('H');
      const x = await r.note('X');
      const l = newId();
      const k = chipNode(newId(), l);
      await r.save('insert L and K', host, textDoc([chipNode(l, x), k]));
      await r.save('remove L keeping K', host, textDoc([k]));
    }));
    test('stale paste of a foreign link with a deleted target', () => sequence('foreign', async r => {
      const host = await r.note('H');
      const other = await r.note('Other');
      const x = await r.note('X');
      const link = await r.run('explicit link', () => r.store.createBinaryLink(other, x, { label: 'Keep' }));
      await r.run('delete target', () => r.store.deleteEntity(x), { deleting: [x] });
      const saved = await r.save('paste into conflict copy', host, textDoc([chipNode(link.id, x)]), {
        baseVersions: [contentVersion('stale')],
      });
      expect(saved.conflictCopyId).toBeString();
      expect(r.state().entities.get(link.id)?.deletedAt).toBeNull();
    }));
    test('slot counts, cascades and changes between auto and chip', () => sequence('slots', slotScenario));
  });
}

async function memberRedo(r: Runner, conflict: string, faulty = false) {
  const { store, other, history, run, travel } = r;
  const rel = await run('createRelation', () => store.createRelation({}));
  const slot = await r.add(rel.id, newId(), true, undefined, faulty);
  await travel('undo', 'done');
  expect(r.state().entities.get(slot.targetId)?.deleteCause).toBe('user');
  expect(r.state().entities.get(rel.id)?.deletedAt).toBeNull();
  if (conflict === 'disk full') {
    const pending = history.nextRedo();
    const recover = failWrite(store, 1);
    try {
      await travel('redo', 'failed');
    } finally {
      recover();
    }
    expect(history.nextRedo()).toBe(pending);
    await travel('redo', 'done');
    expect(r.state().count(rel.id)).toBe(1);
    expect(r.state().slots(rel.id)[0].id).toBe(slot.id);
    return;
  }
  if (conflict === 'deleted relation') {
    await run('writer 2 deleteEntity', () => other.deleteEntity(rel.id), { deleting: [rel.id] });
  } else {
    await run('writer 2 occupy slot', () => other.linkRole({ ...slot, targetId: rel.id }));
  }
  await travel('redo', 'refused');
  expect(history.nextRedo()).toBeNull();
  expect(r.state().entities.get(slot.targetId)?.deleteCause).toBe('user');
}

async function chipScenario(r: Runner) {
  const { store, run } = r;
  const host = await r.note('Host');
  const target = await r.note('Target');
  const link = await run('createBinaryLink', () => store.createBinaryLink(host, target));
  await r.save('save host chip', host, textDoc([chipNode(link.id, target)]));
  await r.save('save chip-only notes', link.id, textDoc([chipNode(newId(), target)]));
  expect(r.state().entities.get(link.id)?.linkOrigin).toBe('explicit');
  await r.save('remove host chip', host, '');
  expect(r.state().entities.get(link.id)?.deletedAt).toBeNull();
  for (const id of [host, target]) {
    await run('delete endpoint', () => store.deleteEntity(id), { deleting: [id] });
    expect(r.state().entities.get(link.id)?.deletedAt).toBeNull();
  }
}

async function slotScenario(r: Runner) {
  const { store, run, state } = r;
  const a = await r.note('A');
  const b = await r.note('B');
  const link = newId();
  const save = (on: boolean) => r.save(on ? 'insert chip' : 'remove chip', a, on ? textDoc([chipNode(link, b)]) : '');
  const remove = () => run('delete B', () => store.deleteEntity(b), { deleting: [b] });
  const restore = () => run('restore B', () => store.restoreEntity(b));
  const cause = () => state().entities.get(link)?.deleteCause;
  await save(true);
  await remove();
  await save(false);
  expect(cause()).toBe('auto');
  await restore();
  expect(cause()).toBe('chip');
  await remove();
  await save(true);
  expect(cause()).toBe('auto');
  await restore();
  expect(cause()).toBeNull();
  const empty = await run('annotated empty relation', () => store.createRelation({ props: { known: true } }));
  await run('clear last annotation', () => store.patchEntity(empty.id, { props: {} }));
  expect(state().entities.get(empty.id)?.deletedAt).toBeNull();
  const self = await run('self link', () => store.createBinaryLink(b, b));
  await r.save('own self chip', b, textDoc([chipNode(self.id, b)]));
  const roles = [a, b, b].map(targetId => ({ targetId, roleName: 'member' }));
  const hub = await run('repeated roles', () => store.createRelation({ title: 'Hub', roles }));
  await run('clear title', () => store.patchEntity(hub.id, { title: '' }));
  const dependent = await run('link to self link', () => store.createBinaryLink(a, self.id));
  await r.save('own both chips', a, textDoc([chipNode(link, b), chipNode(dependent.id, self.id)]));
  await remove();
  expect(state().entities.get(dependent.id)?.deleteCause).toBe('auto');
  expect(state().entities.get(self.id)?.deleteCause).toBe('auto');
  expect(state().count(hub.id)).toBe(1);
  await restore();
  expect(state().count(self.id)).toBe(2);
  expect(state().entities.get(self.id)?.deletedAt).toBeNull();
  expect(state().entities.get(dependent.id)?.deletedAt).toBeNull();
  await remove();
  await run('delete A', () => store.deleteEntity(a), { deleting: [a] });
  expect(state().entities.get(hub.id)?.deleteCause).toBe('auto');
}

// Select from currently legal actions, favouring kinds not yet drawn in this seed.
// Backup order is stable (monotonic ids), unlike wall-clock ordering of list results.
async function generate(r: Runner, seed: number) {
  const { pick } = randomPicker(seed);
  const { store, other, history, record, run, refuse } = r;
  const used = new Set<string>();
  const folder = async (name: string, parentId?: string) => {
    const f = await run('createFolder ' + name, () => store.createFolder({ name, parentId }));
    record(createdFolderStep(store, f.id, name));
    return f.id;
  };
  const root = await folder('Root');
  const child = await folder('Child', root);
  const first = await r.note('First', child);
  const second = await r.note('Second');
  await refuse('cycle', () => store.setFolder([{ id: root, folderId: child }]), FolderError);
  const moved = await run('deleteFolders', () => store.deleteFolders([child]));
  record(deletedFolderStep(store, child, 'Child', { current: moved }));
  await refuse('move to deleted folder', () => store.setFolder([{ id: first, folderId: child }]), StateChangedError);
  await refuse('create in deleted folder', () => store.createNote({ folderId: child }), StateChangedError);
  await r.travel('undo', 'done');
  const moves = [{ id: child, folderId: null }];
  const previous = await run('move folder to top level', () => store.setFolder(moves));
  record(movedStep(store, moves, previous, 'move', 'move'));
  await r.travel('undo', 'done');
  const block = (id: string) => docOf(blockNode('paragraph', id, ['line ' + id]));
  await r.save('save block', first, block('first'));
  await moveBlock(r, first, second, 'first');
  await r.travel('undo', 'done');
  await r.travel('redo', 'done');
  const hub = await run('createRelation empty', () => store.createRelation({}));
  r.activate(hub.id);
  await r.add(hub.id, second, false, 'first');
  await r.add(hub.id, second, false);
  await run('block link', () => store.createBinaryLink(first, second, { targetBlockId: 'first' }));

  for (let i = 0; i < 75; i++) {
    const s = r.state();
    const { entities, roles, folders, views, placements } = s.graph;
    const live = entities.filter(e => e.deletedAt == null);
    const trash = entities.filter(e => e.deleteCause === 'user');
    const relations = live.filter(e => e.kind === 'relation');
    const bare = relations.filter(e => e.linkOrigin === 'inline');
    const slots = roles.filter(role => s.entities.get(role.relationId)!.deletedAt == null);
    const dirs = folders.filter(f => f.deletedAt == null);
    const gone = folders.filter(f => f.deletedAt != null);
    const blocks = live.flatMap(e => {
      const id = parseContent(e.content)?.content?.[0]?.attrs?.blockId;
      return typeof id === 'string' ? [{ host: e.id, id }] : [];
    });
    const chips = live.flatMap(e => extractChips(e.content).filter(c => s.entities.get(c.targetId)?.deletedAt === null)
      .map(c => ({ ...c, host: e.id })));
    const room = entities.length < 34;
    const name = 'item ' + i;
    const actions = new Map<string, () => Promise<unknown>>();
    const offer = (kind: string, act: () => Promise<unknown>) => actions.set(kind, act);
    if (room || !live.length) offer('note', () => r.note(name, pick(dirs)?.id));
    if (room) offer('relation', async () => {
      const rel = await run('createRelation', () => store.createRelation({}));
      r.activate(rel.id);
    });
    if (room) offer('import', async () => {
      const id = newId();
      await run('importEntities', () => store.importEntities({
        entities: [{ id, kind: 'note', title: name, content: block(name), props: {}, createdAt: i, updatedAt: i }], roles: [],
      }));
      r.activate(id);
    });
    offer('folder', () => folder(name, pick(dirs)?.id));
    if (dirs.length) {
      const f = pick(dirs);
      offer('rename', async () => {
        await run('renameFolder', () => store.renameFolder(f.id, name));
        record(renamedFolderStep(store, f.id, f.name, name));
      });
      offer('delete folder', async () => {
        const current = await run('deleteFolders', () => store.deleteFolders([f.id]));
        record(deletedFolderStep(store, f.id, f.name, { current }));
      });
      const destination = pick([null, ...dirs.map(d => d.id)]);
      const move = async (id: string, folderId: string | null) => {
        const moves = [{ id, folderId }];
        const previous = await run('setFolder ' + id, () => store.setFolder(moves));
        record(movedStep(store, moves, previous, name, name));
      };
      if (live.length) offer('file', () => move(pick(live).id, f.id));
      offer('reparent', () => move(f.id, null));
      if (destination) offer('cycle', () => refuse('folder inside itself', () =>
        store.setFolder([{ id: destination, folderId: destination }]), FolderError));
    }
    if (gone.length) offer('restore folder', () => run('restoreFolders', () => store.restoreFolders([pick(gone).id], [])));
    if (trash.length) {
      const id = pick(trash).id;
      offer('purge', async () => {
        const change: Transition = {};
        await run('purgeEntities', async () => {
          change.purged = await store.purgeEntities([id]);
          history.forget(change.purged);
        }, change);
      });
      for (const batch of [true, false]) offer('restore' + batch, async () => {
        const ids = batch ? trash.slice(0, 2).map(e => e.id) : [id];
        await run(batch ? 'restoreEntities' : 'restoreEntity', () => batch ? store.restoreEntities(ids) : store.restoreEntity(id));
        record(activatedStep(store, ids, words), { undo: { deleting: ids } });
      });
    }
    if (history.nextUndo()) offer('undo', () => r.travel('undo'));
    if (history.nextRedo()) offer('redo', () => r.travel('redo'));
    if (live.length) {
      const e = pick(live);
      const id = e.id;
      const target = pick(live).id;
      const viewId = views[0].id;
      const place = { entityId: id, placement: { entityId: id, viewId, x: i, y: -i, styleJson: '{}' } };
      for (const checked of [true, false]) offer('placement' + checked, async () => {
        const previous = placements.find(p => p.entityId === id) ?? null;
        const writes = checked ? [{ ...place, expect: previous }] : [place];
        const written = await run('setPlacements ' + checked, () => store.setPlacements(viewId, writes));
        record(placementStep(store, viewId, [place], Promise.resolve(written), words));
      });
      offer('pin', async () => {
        const pinned = e.pinnedAt == null;
        await run('setPinned', () => store.setPinned(id, pinned));
        record(pinnedStep(store, id, name, pinned));
      });
      offer('other', () => run('writer 2 patchEntity', () => other.patchEntity(id, { title: name })));
      offer('other delete', () => run('writer 2 deleteEntity', () => other.deleteEntity(id), { deleting: [id] }));
      for (const batch of [true, false]) offer('delete' + batch, async () => {
        const ids = batch ? live.slice(-2).map(row => row.id) : [id];
        await run(batch ? 'deleteEntities' : 'deleteEntity', async () => {
          if (batch) await store.deleteEntities(ids);
          else await store.deleteEntity(id);
        }, { deleting: ids });
        record(deletedStep(store, ids, words), { redo: { deleting: ids } });
      });
      offer('annotate', () => run('set title and props', () => store.patchEntity(id, { title: name, props: { n: i } })));
      offer('clear', () => run('clear title and props', () => store.patchEntity(id, { title: '', props: {} })));
      offer('text', () => r.save('save text block', id, block(name)));
      offer('remove', () => r.save('remove chips', pick(chips)?.host ?? id, ''));
      if (room) {
        offer('stale', async () => {
          const saved = await r.save('stale baseVersions', id, block(name), { baseVersions: [contentVersion('old')] });
          expect(saved.conflictCopyId).toBeString();
        });
        offer('binary', () => run('plain link', () => store.createBinaryLink(id, target)));
        offer('self', () => run('self link', () => store.createBinaryLink(id, id)));
        offer('label', () => run('labelled link', () => store.createBinaryLink(id, target, { label: name })));
        const chip = chipNode(newId(), target);
        offer('duplicate', () => r.save('duplicate chips', id, textDoc([chip, chip])));
        if (bare.length) offer('notes', () => r.save('chip-only notes', pick(bare).id, textDoc([chip])));
        if (chips.length && live.length > 1) offer('paste', () => {
          const c = pick(chips);
          const host = pick(live.filter(row => row.id !== c.host));
          return r.save('paste chip', host.id, textDoc([chipNode(c.relationId, c.targetId)]));
        });
        if (blocks.length) offer('block chip', () => {
          const b = pick(blocks);
          return r.save('block chip', id, textDoc([chipNode(newId(), b.host, b.id)]));
        });
      }
      if (blocks.length && live.length > 1) offer('move block', () => {
        const b = pick(blocks);
        return moveBlock(r, b.host, pick(live.filter(row => row.id !== b.host)).id, b.id);
      });
      if (relations.length) {
        const rel = pick(relations);
        if (room) offer('new member', () => r.add(rel.id));
        offer('member', () => r.add(rel.id, id, false));
      }
      if (bare.length) offer('remove link', async () => {
        const link = pick(bare).id;
        const roles = await store.getRelationRoles(link);
        const removal = store.removeLink(link);
        await run('removeLink', () => removal);
        record(removedLinkStep(store, roles, removal, name, write => write()));
      });
      if (slots.length) {
        const slot = pick(slots);
        offer('patch role', async () => {
          await run('patchRole', () => store.patchRole(slot.id, { roleName: name }));
          record(renamedRoleStep(store, slot, slot.roleName, name));
        });
        offer('swap', async () => {
          const role = (await store.getRelationRoles(slot.relationId)).find(row => row.id === slot.id)!;
          const to = { targetId: id };
          if (id === role.targetId || id === slot.relationId) return;
          const done = store.swapMember(slot.id, to);
          const swapped = await run('swapMember', () => done.catch((error: unknown) => {
            if (!(error instanceof MemberError)) throw error;
            return null;
          }));
          if (swapped) record(swappedMemberStep(store, role, to, done, { from: name, to: name }, write => write()));
        });
        offer('unlink', async () => {
          const role = (await store.getRelationRoles(slot.relationId)).find(row => row.id === slot.id)!;
          const removed = await run('unlinkRole', () => store.unlinkRole(slot.id));
          record(removedMemberStep(store, role, Promise.resolve(removed), name));
        });
      }
    }
    const choices = [...actions.keys()];
    const fresh = choices.filter(k => !used.has(k));
    const historyAction = history.nextRedo() && pick([true, false]) ? 'redo'
      : history.nextUndo() && pick([0, 1, 2, 3, 4, 5]) === 0 ? 'undo' : null;
    const kind = historyAction ?? pick(fresh.length ? fresh : choices);
    used.add(kind);
    await actions.get(kind)!();
    if (!fresh.length) used.clear();
  }
}

async function moveBlock(r: Runner, fromId: string, toId: string, id: string) {
  const body = r.state().entities.get(fromId)!.content;
  const taken = takeBlocks(body, [id])!;
  const moved = await r.run('moveBlocks', () => r.store.moveBlocks({
    fromId, toId, blocks: taken.blocks.map(b => b.node), fromContent: JSON.stringify(taken.left), baseVersions: [contentVersion(body)],
  }));
  r.record(blockMoveStep(r.store, { fromId, toId }, Promise.resolve(moved), write => write()));
}
