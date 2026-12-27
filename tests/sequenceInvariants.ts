// E3. Derive expectations from the exported rows, independently of the store's lifecycle decisions.
import { expect } from 'bun:test';
import { extractChips, extractPlainText, getDisplayName } from '../src/core/tiptap';
import type { RelationRole } from '../src/core/types';
import type { BackupEntity } from '../src/store/backup';
import type { IGraphStore, SaveContentResult } from '../src/store/interface';
import { graphOf } from './backupGraph';
import type { StoreHarness } from './storeContract';

export type CheckBoard = (store: IGraphStore, view: string) => Promise<void>;
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;

export async function snapshot(store: IGraphStore) {
  const backup = await store.exportGraph();
  const graph = graphOf(backup);
  const rows = await store.listEntities({ includeDeleted: true });
  const entities = new Map(graph.entities.map(e => [e.id, e]));
  const members = new Map(rows.map(e => [e.id, e]));
  expect([...members.keys()].sort()).toEqual([...entities.keys()]);
  const plainText = new Map(graph.entities.map(e => [e.id, members.get(e.id)!.plainText]));
  const roles = new Map<string, RelationRole[]>();
  const incoming = new Map<string, Set<string>>();
  for (const r of graph.roles) {
    if (!roles.has(r.relationId)) roles.set(r.relationId, []);
    roles.get(r.relationId)!.push(r);
    if (!incoming.has(r.targetId)) incoming.set(r.targetId, new Set());
    incoming.get(r.targetId)!.add(r.relationId);
  }
  const slots = (id: string) => roles.get(id) ?? [];
  const count = (id: string) => slots(id).filter(r => entities.get(r.targetId)?.deletedAt === null).length;
  return { backup, graph, plainText, members, entities, incoming, slots, count };
}

export function checkSaveReceipt(after: Snapshot, requestedId: string, saved: SaveContentResult) {
  // A stale save returns the original body, but its links belong to the copy.
  const hostId = saved.conflictCopyId ?? requestedId;
  const counts = new Map<string, number>();
  for (const { relationId } of extractChips(after.entities.get(hostId)!.content)) {
    if (relationId) counts.set(relationId, (counts.get(relationId) ?? 0) + 1);
  }
  const expected = [...counts.keys()].filter(id => {
    const row = after.entities.get(id);
    return row?.kind !== 'relation' || row.hostId !== hostId || row.deletedAt !== null || counts.get(id)! > 1;
  });
  expect(saved.unresolved, 'unresolved receipt for ' + hostId).toEqual(expected);
}

const annotated = (e: BackupEntity) => !!e.title?.trim() || Object.keys(e.props).length > 0 ||
  !!extractPlainText(e.content) || extractChips(e.content).length > 0;

export interface Transition {
  unchanged?: string;
  undoAdd?: string;
  purged?: string[];
  deleting?: readonly string[];
}

function checkRows(before: Snapshot, after: Snapshot, change: Transition, explicit: Set<string>) {
  const { graph, entities, slots, count } = after;
  const live = new Map(graph.folders.filter(f => f.deletedAt == null).map(f => [f.id, f]));
  for (const f of live.values()) {
    const path = new Set<string>();
    for (let id: string | null = f.id; id !== null; id = live.get(id)!.parentId) {
      expect(live.has(id), 'missing live parent ' + id).toBe(true);
      expect(path.has(id), 'folder cycle at ' + id).toBe(false);
      path.add(id);
    }
  }
  for (const r of graph.roles) {
    expect(entities.get(r.relationId)?.kind, r.id).toBe('relation');
    expect(entities.has(r.targetId), r.id).toBe(true);
  }
  for (const p of graph.placements) {
    expect(graph.views.some(v => v.id === p.viewId)).toBe(true);
    expect(entities.has(p.entityId), p.entityId).toBe(true);
  }
  for (const id of before.entities.keys()) {
    if (!entities.has(id)) expect(change.purged ?? [], 'unreported disappearance').toContain(id);
  }
  for (const id of change.purged ?? []) {
    explicit.delete(id);
    const tombstone = entities.get(id);
    if (tombstone) {
      expect(tombstone).toMatchObject({ kind: 'relation', deleteCause: 'auto', content: '', props: {}, linkOrigin: 'inline' });
      expect(tombstone.title).toBeUndefined();
      expect(slots(id)).toHaveLength(0);
    }
  }
  for (const e of graph.entities) {
    const { id, deleteCause, deletedAt } = e;
    if (e.folderId != null) expect(live.has(e.folderId), id).toBe(true);
    if (deletedAt == null) expect(deleteCause, id).toBeNull();
    else expect(['user', 'auto', 'chip'], id).toContain(deleteCause ?? '');
    if (e.kind !== 'relation') continue;
    const roles = slots(id);
    expect(['inline', 'explicit'], id).toContain(e.linkOrigin ?? '');
    if (e.linkOrigin === 'explicit') explicit.add(id);
    const notes = annotated(e);
    if (explicit.has(id) || notes || roles.length > 2 || roles.some(r => !['source', 'target'].includes(r.roleName))) {
      expect(e.linkOrigin, 'promotion of ' + id).toBe('explicit');
    }

    // The text names what the graph links (swapMember changes both).
    const host = e.linkOrigin === 'inline' && deletedAt == null && e.hostId ? entities.get(e.hostId) : null;
    for (const chip of host ? extractChips(host.content) : []) {
      if (chip.relationId === id) expect(roles.map(r => r.targetId + '#' + (r.targetBlockId ?? '')), 'chip of ' + id).toContain(chip.targetId + '#' + (chip.targetBlockId ?? ''));
    }

    // Empty relations are legal. Evaluate only when a member was lost or a slot unlinked,
    // including an inactive slot. Undoing an add can put back an empty relation.
    const old = before.entities.get(id);
    if (old?.deletedAt !== null || change.deleting?.includes(id) || change.purged?.length) continue;
    const removed = before.slots(id).filter(r => !roles.some(s => s.id === r.id));
    const lost = roles.some(r => before.entities.get(r.targetId)?.deletedAt === null && entities.get(r.targetId)!.deletedAt != null);
    if (!lost && !removed.some(r => r.id !== change.undoAdd)) continue;
    const shouldGo = e.linkOrigin === 'inline' ? count(id) < 2 : !notes && count(id) === 0;
    // One write can take a link's end and prune the link itself, when no chip holds it: then the chip is the reason.
    const chipless = e.linkOrigin === 'inline' && !!e.hostId && !entities.get(e.hostId)!.content.includes(id);
    if (shouldGo && chipless && deleteCause === 'chip') continue;
    expect(deleteCause, 'slot loss at ' + id + ' (' + count(id) + ' active)').toBe(shouldGo ? 'auto' : null);
  }
}

const newest = (a: BackupEntity, b: BackupEntity) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1);

async function projections(store: IGraphStore, s: Snapshot, ids: Iterable<string>) {
  const active = s.graph.entities.filter(e => e.deletedAt == null).sort(newest);
  const trash = s.graph.entities.filter(e => e.deleteCause === 'user')
    .sort((a, b) => b.deletedAt! - a.deletedAt! || (a.id < b.id ? 1 : -1));
  expect(await store.listTrash()).toEqual(trash.map(e => s.members.get(e.id)!));
  // Independent bare-link check (decision #152): inline links, or active explicit relations with no
  // title, no plainText, and two whole-entity source/target slots.
  const isBare = (e: BackupEntity) => {
    if (e.kind !== 'relation') return false;
    if (e.linkOrigin === 'inline') return true;
    if (e.title?.trim() || (s.plainText.get(e.id) ?? '').trim()) return false;
    const slots = s.slots(e.id);
    return slots.length === 2 && slots.every(r => !r.targetBlockId) && slots.some(r => r.roleName === 'source') && slots.some(r => r.roleName === 'target');
  };
  for (const skipBareLinks of [false, true]) {
    const expected = active.filter(e => !skipBareLinks || !isBare(e)).map(e => ({
      id: e.id, kind: e.kind, name: getDisplayName(e, s.plainText.get(e.id)), titled: !!e.title?.trim(),
      createdAt: e.createdAt, updatedAt: e.updatedAt, pinnedAt: e.pinnedAt ?? null, folderId: e.folderId ?? null,
    }));
    expect(await store.listSummaries(skipBareLinks ? { skipBareLinks } : undefined)).toEqual(expected);
  }
  for (const id of ids) {
    const expected = active.filter(e => s.incoming.get(id)?.has(e.id)).map(e => ({
      relation: s.members.get(e.id)!,
      roles: [...s.slots(e.id)].sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1))
        .map(r => ({ ...r, target: s.members.get(r.targetId)!, active: s.entities.get(r.targetId)!.deletedAt == null })),
    }));
    expect(await store.getEntityRelations(id), 'relations of ' + id).toEqual(expected);
  }
}

function sameState(before: Snapshot, after: Snapshot, reason: string) {
  expect(after.graph, reason).toEqual(before.graph);
  expect(after.plainText, reason + ' (plainText)').toEqual(before.plainText);
}

export function invariants(harness: StoreHarness, checkBoard: CheckBoard) {
  const explicit = new Set<string>();
  return async (store: IGraphStore, before: Snapshot, after: Snapshot, change: Transition, index: number, full: boolean) => {
    if (change.unchanged) sameState(before, after, 'atomicity violation after ' + change.unchanged);
    checkRows(before, after, change, explicit);
    const ids = [...after.entities.keys()];
    const affected = new Set<string>();
    if (ids.length) affected.add(ids[index % ids.length]);
    for (const id of new Set([...before.entities.keys(), ...ids])) {
      if (!Bun.deepEquals(before.entities.get(id), after.entities.get(id)) || !Bun.deepEquals(before.slots(id), after.slots(id))) {
        affected.add(id);
        for (const role of [...before.slots(id), ...after.slots(id)]) affected.add(role.targetId);
      }
    }
    await projections(store, after, full ? ids : affected);
    if (!full) return;
    for (const view of after.graph.views) await checkBoard(store, view.id);

    const fresh = harness.newProfile().open();
    try {
      await fresh.init();
      await fresh.restoreGraph(after.backup);
      const copy = await snapshot(fresh);
      sameState(after, copy, 'backup round trip');
      await projections(fresh, copy, ids);
      for (const view of copy.graph.views) await checkBoard(fresh, view.id);
    } finally {
      fresh.close();
    }
  };
}
