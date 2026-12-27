// Shared internal helpers for GraphStore: row conversions, query builders, slot lookups, link
// writers, state checks, and placement persistence.

import { newId } from '../core/id';
import { contentVersion } from '../core/version';
import { getDisplayName, type ChipRef } from '../core/tiptap';
import {
  EMPTY_JSON,
  ROLE_SOURCE,
  ROLE_TARGET,
  type Entity,
  type EntitySummary,
  type RelationRole,
  type ViewPlacement,
} from '../core/types';
import type { BoardEntityRow, EntityRow, SummaryQuery, SummaryRow } from './backend';
import type { GraphTx } from './graphTx';
import {
  DEFAULT_WHITEBOARD_TITLE,
  EntityNotFoundError,
  StateChangedError,
  type BoardEntity,
  type JsonValue,
  type ListEntitiesFilter,
  type ListSummariesFilter,
  type PlacementPart,
  type PlacementWrite,
  type RoleWithTarget,
  type StateCheck,
} from './interface';
import { isActive, isAnnotated, isUpgraded } from './lifecycle';

// Older databases and backups can still have inline links with chip-only notes.
export function normalizeAnnotation(row: EntityRow): EntityRow {
  return row.kind === 'relation' && row.linkOrigin === 'inline' && isAnnotated(row)
    ? { ...row, linkOrigin: 'explicit' }
    : row;
}

/** An empty note, for writeBody to fill. */
export function newNoteRow(now: () => number, id: string, title?: string): EntityRow {
  const ts = now();
  return {
    id,
    kind: 'note',
    ...(title !== undefined ? { title } : {}),
    parentId: null,
    content: '',
    props: {},
    linkOrigin: null,
    createdAt: ts,
    updatedAt: ts,
    deletedAt: null,
    deleteCause: null,
    hostId: null,
    folderId: null,
    plainText: '',
  };
}

/** A new note's row, never over an entity that is there. */
export async function putNewNote(
  tx: GraphTx,
  now: () => number,
  id: string,
  title: string | undefined,
  titleStamp: number,
  folderId: string | null = null,
): Promise<EntityRow> {
  if (await tx.getEntity(id)) throw new StateChangedError([id]);
  const row = { ...newNoteRow(now, id, title), titleStamp, folderId };
  tx.putEntity(row);
  return row;
}

export async function seedWhiteboard(tx: GraphTx): Promise<void> {
  if ((await tx.listViews()).some((view) => view.viewType === 'whiteboard')) return;
  tx.putView({ id: newId(), viewType: 'whiteboard', title: DEFAULT_WHITEBOARD_TITLE, queryJson: EMPTY_JSON });
}

/** A placement as the backends store it: no size is `null`, no style is `{}`. */
export function storedPlacement(p: ViewPlacement): ViewPlacement {
  return {
    viewId: p.viewId,
    entityId: p.entityId,
    x: p.x,
    y: p.y,
    width: p.width ?? null,
    height: p.height ?? null,
    styleJson: p.styleJson || EMPTY_JSON,
  };
}

const PART_FIELDS = { at: ['x', 'y'], size: ['width', 'height'], style: ['styleJson'] } as const;
export const ALL_PARTS: readonly PlacementPart[] = ['at', 'size', 'style'];

/** The parts a write sets: all of them for a whole write and for a removal. */
export function writtenParts(write: PlacementWrite): readonly PlacementPart[] {
  return (write.placement && write.only) || ALL_PARTS;
}

export function samePlacement(a: ViewPlacement | null, b: ViewPlacement | null, parts = ALL_PARTS): boolean {
  if (!a || !b) return a === b;
  const [x, y] = [storedPlacement(a), storedPlacement(b)];
  return parts.every((part) => PART_FIELDS[part].every((field) => x[field] === y[field]));
}

/** What a write leaves stored where `before` was: with `only`, the other parts stay. */
function writtenOver(before: ViewPlacement | null, next: ViewPlacement, only?: readonly PlacementPart[]): ViewPlacement {
  const to = storedPlacement(next);
  if (!before || !only) return to;
  const set = only.flatMap((part) => PART_FIELDS[part]).map((field) => [field, to[field]]);
  return { ...storedPlacement(before), ...Object.fromEntries(set) };
}

/**
 * The view a card's stamp is kept under: the board's own for a whole write, one for each part
 * otherwise (PlacementStamp, decision #143). A part was last written at the later of the two.
 */
export function stampView(viewId: string, part?: PlacementPart): string {
  return part ? `${viewId}#${part}` : viewId;
}

export function listQuery({ kind, search = '' }: ListEntitiesFilter): SummaryQuery {
  return { ...(kind ? { kind } : {}), terms: search.toLowerCase().split(/\s+/).filter(Boolean) };
}

export function summaryQuery({ skipBareLinks, searchIn, dates, ...filter }: ListSummariesFilter): SummaryQuery {
  return {
    ...listQuery(filter),
    // An upgraded link is promoted to 'explicit' by the write that upgrades it, so 'inline' means bare.
    ...(skipBareLinks ? { skipInline: true } : {}),
    ...(searchIn ? { searchIn } : {}),
    ...(dates ? { dates } : {}),
  };
}

export function toSummary({ id, kind, title, firstLine, createdAt, updatedAt, pinnedAt, folderId }: SummaryRow): EntitySummary {
  return {
    id,
    kind,
    name: getDisplayName({ kind, title: title ?? undefined, content: '' }, firstLine ?? ''),
    titled: !!title?.trim(),
    createdAt,
    updatedAt,
    pinnedAt: pinnedAt ?? null,
    folderId: folderId ?? null,
  };
}

export function bySlotOrder(a: RelationRole, b: RelationRole): number {
  return a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1);
}

/** A stored UI setting: null when there is none, or its text isn't JSON (written by something else). */
export function parseUiState(text: string | null): JsonValue | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return null;
  }
}

/** Each relation's slots, in order, with their members. */
export function rolesWithTargets<E extends Pick<Entity, 'id' | 'deletedAt'>>(
  roles: readonly RelationRole[],
  entities: readonly E[],
): Map<string, RoleWithTarget<E>[]> {
  const members = new Map(entities.map((entity) => [entity.id, entity]));
  const byRelation = new Map<string, RoleWithTarget<E>[]>();
  for (const role of [...roles].sort(bySlotOrder)) {
    const target = members.get(role.targetId) ?? null;
    const slots = byRelation.get(role.relationId) ?? [];
    slots.push({ ...role, target, active: isActive(target) });
    byRelation.set(role.relationId, slots);
  }
  return byRelation;
}

export function toBoardEntity({ title, content, ...row }: BoardEntityRow): BoardEntity {
  return { ...row, title: title ?? undefined, ...(content == null ? {} : { content }) };
}

/** The domain Entity: the row without the store-internal columns (plainText is shown, read-only). */
export function toEntity(row: EntityRow): Entity {
  const { deleteCause: _deleteCause, hostId: _hostId, linkTargets: _linkTargets, titleStamp: _titleStamp, ...entity } = row;
  return { ...entity, pinnedAt: row.pinnedAt ?? null, folderId: row.folderId ?? null };
}

/**
 * A body save is stale when it names the versions it was made from (baseVersions) and the stored
 * body is none of them, unless the two bodies are already the same.
 */
export function isStaleSave(stored: string, incoming: string, baseVersions: readonly string[] | undefined): boolean {
  if (!baseVersions || baseVersions.length === 0 || stored === incoming) return false;
  return !baseVersions.includes(contentVersion(stored));
}

/**
 * A binary link from `sourceId` to `targetId` (and block): one slot holds the source, and another
 * slot, not the same one, holds the target. Slots are matched by member, never by role name.
 */
export function isSameBinaryLink(
  roles: readonly RelationRole[],
  sourceId: string,
  targetId: string,
  targetBlockId: string | null,
): boolean {
  const holds = (role: RelationRole, id: string, blockId: string | null) =>
    role.targetId === id && (role.targetBlockId || null) === blockId;
  const source = roles.findIndex((role) => holds(role, sourceId, null));
  return source !== -1 && roles.some((role, i) => i !== source && holds(role, targetId, targetBlockId));
}

export async function rolesOf(tx: GraphTx, relationId: string): Promise<RelationRole[]> {
  const roles = await tx.queryRoles({ relationId });
  return roles.sort(bySlotOrder);
}

/** The slot of the note that holds the link's chip: its first one, whatever its name, if several point at that note. */
export function hostSlot(roles: readonly RelationRole[], hostId: string): RelationRole | undefined {
  const holds = (role: RelationRole) => role.targetId === hostId && !role.targetBlockId;
  return roles.find((role) => holds(role) && role.sortOrder === 0) ?? roles.find(holds);
}

export async function relationIdsTargeting(tx: GraphTx, targetId: string): Promise<string[]> {
  const roles = await tx.queryRoles({ targetId });
  roles.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return [...new Set(roles.map((r) => r.relationId))];
}

export async function countActive(tx: GraphTx, roles: RelationRole[]): Promise<number> {
  const targets = await tx.getEntities(roles.map((r) => r.targetId));
  return targets.filter(isActive).length;
}

export async function isActiveId(tx: GraphTx, id: string): Promise<boolean> {
  return !!id && isActive(await tx.getEntity(id));
}

export async function requireActive(tx: GraphTx, id: string): Promise<EntityRow> {
  const row = await tx.getEntity(id);
  if (!row) throw new Error(`Entity not found: ${id}`);
  if (!isActive(row)) throw new Error(`Entity is deleted: ${id}`);
  return row;
}

/** One-way 'inline' -> 'explicit' promotion once a link is upgraded (never reverts). */
export async function promoteIfUpgraded(tx: GraphTx, id: string): Promise<void> {
  const row = await tx.getEntity(id);
  if (!row || row.kind !== 'relation' || row.linkOrigin !== 'inline') return;
  if (isUpgraded(row, await rolesOf(tx, id))) {
    tx.putEntity({ ...row, linkOrigin: 'explicit' });
  }
}

export function writeBinaryLink(
  tx: GraphTx,
  now: () => number,
  relationId: string,
  sourceId: string,
  target: Pick<ChipRef, 'targetId' | 'targetBlockId'>,
  label?: string,
): EntityRow {
  const { targetId, targetBlockId } = target;
  const ts = now();
  const row: EntityRow = {
    id: relationId,
    kind: 'relation',
    parentId: null,
    content: '',
    props: {},
    linkOrigin: label?.trim() ? 'explicit' : 'inline', // a labelled link is born upgraded
    createdAt: ts,
    updatedAt: ts,
    deletedAt: null,
    deleteCause: null,
    hostId: sourceId, // its chip lives in the source's body
    plainText: '',
  };
  if (label?.trim()) row.title = label.trim();
  tx.putEntity(row);
  tx.putRole({ id: newId(), relationId, targetId: sourceId, targetBlockId: null, roleName: ROLE_SOURCE, sortOrder: 0 });
  tx.putRole({ id: newId(), relationId, targetId, targetBlockId: targetBlockId || null, roleName: ROLE_TARGET, sortOrder: 1 });
  return row;
}

/**
 * The link for a chip in `host`'s body. A soft-deleted host (a late save, or a staged edit) never
 * gains an active link: the link is filed as deleted in the host's own cascade ('auto', same
 * stamp), exactly as if it had existed when the host was deleted, so restoring the host brings it
 * back. A chip that points at a block (`targetBlockId`) gives its link's target slot that block.
 * Returns whether the link is active.
 */
export function writeChipLink(
  tx: GraphTx,
  now: () => number,
  relationId: string,
  host: EntityRow,
  chip: ChipRef,
): boolean {
  const row = writeBinaryLink(tx, now, relationId, host.id, chip);
  if (isActive(host)) return true;
  tx.putEntity({ ...row, deletedAt: host.deletedAt, deleteCause: 'auto' });
  return false;
}

/** StateCheck: throws, before anything is written, unless every id is as `expect` says. */
export async function checkState(tx: GraphTx, ids: readonly string[], { expect }: StateCheck): Promise<void> {
  if (!expect) return;
  const rows = await tx.getEntities(ids);
  const changed = ids.filter((_, i) => !rows[i] || isActive(rows[i]) !== (expect === 'active'));
  if (changed.length > 0) throw new StateChangedError(changed);
}

/** `isNewer`: whether a stored stamp is one this write must not lower; null when none can be (StagedLayout.newerThan). */
export async function putPlacements(
  tx: GraphTx,
  viewId: string,
  writes: readonly PlacementWrite[],
  stamp: number,
  isNewer: ((stored: number) => boolean) | null,
): Promise<Array<ViewPlacement | null>> {
  // The cards to stamp, by the view their stamp is kept under.
  const stamped = new Map<string, string[]>();
  for (const w of writes) {
    for (const view of w.placement && w.only ? w.only.map((part) => stampView(viewId, part)) : [viewId]) {
      const ids = stamped.get(view);
      if (ids) ids.push(w.entityId);
      else stamped.set(view, [w.entityId]);
    }
  }
  // A few reads at once and the commit, however many cards (each is an IPC call on desktop).
  const [before, existing, stamps] = await Promise.all([
    tx.getPlacements(viewId, writes.map((w) => w.entityId)),
    tx.existingIds(writes.filter((w) => w.placement || w.expect !== undefined).map((w) => w.entityId)),
    Promise.all([...stamped].map(async ([view, ids]) => ({ view, ids, stored: isNewer ? await tx.getPlacementStamps(view, ids) : null }))),
  ]);
  const changed: string[] = [];
  for (const [i, w] of writes.entries()) {
    const check = w.expect !== undefined;
    const only = w.placement ? w.only : undefined;
    if (check && !samePlacement(before[i], w.expect ?? null, only)) changed.push(w.entityId);
    else if ((w.placement || check) && !existing.has(w.entityId)) {
      if (!check) throw new EntityNotFoundError(w.entityId);
      changed.push(w.entityId);
    } else if (only && !before[i]) changed.push(w.entityId); // only a whole write puts a card on the board
  }
  if (changed.length > 0) throw new StateChangedError(changed);
  for (const [i, w] of writes.entries()) {
    if (w.placement) tx.putPlacement(writtenOver(before[i], w.placement, w.only));
    else await tx.deletePlacement(viewId, w.entityId);
  }
  for (const { view, ids, stored } of stamps) {
    ids.forEach((id, i) => {
      if (!stored || !isNewer?.(stored[i])) tx.putPlacementStamp(view, id, stamp);
    });
  }
  return before.map((p) => (p ? storedPlacement(p) : null));
}
