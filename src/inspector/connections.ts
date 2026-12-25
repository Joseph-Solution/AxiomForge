// Pure Inspector model: groups an entity's relations into binary links and N-ary relations,
// and describes relations and their members. No React, no store: unit-tested directly.

import { blockLinkName, blockSnippet, extractChips, findBlock, getDisplayName } from '../core/tiptap';
import { ROLE_SOURCE, ROLE_TARGET, type Entity, type RelationRole } from '../core/types';
import type { LinkItem } from '../editor/linkModel';
import type { EntityRelationsResult, LinkRoleInput, RoleWithTarget } from '../store/interface';

/** How a binary link points relative to the inspected entity. */
export type LinkDirection = 'in' | 'out' | 'self' | 'other';

export interface Connection {
  relation: Entity;
  roles: RoleWithTarget[];
  /** Slots held by the inspected entity (2 for a self-link). */
  mine: RoleWithTarget[];
  /** Every other slot, in sortOrder. */
  others: RoleWithTarget[];
  direction: LinkDirection;
}

export interface GroupedConnections {
  /** Exactly 2 slots: incoming first, then outgoing, self-links, custom-role pairs. */
  binary: Connection[];
  /** 1 slot (unary) or 3+ slots. */
  nary: Connection[];
}

const DIRECTION_ORDER: Record<LinkDirection, number> = { in: 0, out: 1, self: 2, other: 3 };

function directionOf(mine: RoleWithTarget[]): LinkDirection {
  if (mine.length >= 2) return 'self';
  if (mine[0]?.roleName === ROLE_TARGET) return 'in';
  if (mine[0]?.roleName === ROLE_SOURCE) return 'out';
  return 'other';
}

/** Input order (newest relation first) is kept within each direction. */
export function groupConnections(entityId: string, results: EntityRelationsResult[]): GroupedConnections {
  const binary: Connection[] = [];
  const nary: Connection[] = [];
  for (const { relation, roles } of results) {
    const mine = roles.filter((r) => r.targetId === entityId);
    const others = roles.filter((r) => r.targetId !== entityId);
    const connection: Connection = { relation, roles, mine, others, direction: directionOf(mine) };
    (roles.length === 2 ? binary : nary).push(connection);
  }
  binary.sort((a, b) => DIRECTION_ORDER[a.direction] - DIRECTION_ORDER[b.direction]);
  return { binary, nary };
}

/** A binary link's row, seen from `self`: the slot it names and opens, and the slot that points at one block of `self`, if one does. */
export function binaryEnds({ others, mine }: Connection, self: Entity) {
  const other = others.at(0);
  // A self-link shows the slot that isn't the source, so a link to one of its own blocks names it.
  const shown = other ?? mine.find((r) => r.roleName !== ROLE_SOURCE) ?? { target: self, active: true, targetBlockId: null };
  return { other, otherId: other?.targetId ?? self.id, shown, mineToBlock: other ? mine.find((r) => r.targetBlockId) : undefined };
}

/** What a name is made from. Without its body (a whiteboard's BoardEntity), a member is named without its block. */
type Named = Pick<Entity, 'kind' | 'title' | 'plainText'> & { content?: string };

/**
 * A member's name: its target's name, or "Note › block text" for a slot that points at one block
 * (`targetBlockId`), "Note › missing block" once that block is gone from the note.
 */
export function memberName(role: Pick<RoleWithTarget<Named>, 'target' | 'targetBlockId'>): string {
  if (!role.target) return 'Missing entity';
  const name = getDisplayName(role.target);
  return role.targetBlockId && role.target.content !== undefined ? blockLinkName(name, findBlock(role.target.content, role.targetBlockId)) : name;
}

/** A slot that points at a block its note no longer has. */
export function isBlockMissing(role: Pick<RoleWithTarget, 'target' | 'targetBlockId'>): boolean {
  return !!role.targetBlockId && !!role.target && !findBlock(role.target.content, role.targetBlockId);
}

/**
 * For a link to one block of the inspected note: that block's text ("¶ text"), so its backlink says
 * which block is linked. Null for a link to the whole note.
 */
export function linkedBlockLabel(entity: Entity, blockId: string | null | undefined): string | null {
  if (!blockId) return null;
  const block = findBlock(entity.content, blockId);
  return block ? `¶ ${blockSnippet(block.text) || 'empty block'}` : '¶ missing block';
}

/** "Bare [[ ]] link" until upgraded (one-way promotion to 'explicit'), then "Relation". */
export function relationModeLabel(relation: Entity): string {
  return relation.linkOrigin === 'inline' ? 'Bare [[ ]] link' : 'Relation';
}

/** A relation's name for lists: its title, else "A → B" for a link, else its display name. */
export function relationName(relation: Named, roles: readonly RoleWithTarget<Named>[]): string {
  if (relation.title?.trim()) return relation.title.trim();
  const source = roles.find((r) => r.roleName === ROLE_SOURCE);
  const target = roles.find((r) => r.roleName === ROLE_TARGET);
  if (roles.length === 2 && source && target) return `${memberName(source)} → ${memberName(target)}`;
  return getDisplayName(relation);
}

/** Role name suggestions: the relation's own role names first, then the defaults. */
export function suggestRoleNames(roles: ReadonlyArray<Pick<RoleWithTarget, 'roleName'>>): string[] {
  return [...new Set([...roles.map((r) => r.roleName), ROLE_SOURCE, ROLE_TARGET, 'member'])];
}

/** Suggestions matching what's typed (case-insensitive): prefix matches first, then substrings. */
export function filterRoleNames(names: readonly string[], typed: string): string[] {
  const q = typed.trim().toLowerCase();
  if (!q) return [...names];
  const prefix = names.filter((name) => name.toLowerCase().startsWith(q));
  const inside = names.filter((name) => !name.toLowerCase().startsWith(q) && name.toLowerCase().includes(q));
  return [...prefix, ...inside];
}

/** A bare link is its two ends and its chip: removing either end removes the link. */
export function isBare(relation: Pick<Entity, 'linkOrigin'>): boolean {
  return relation.linkOrigin === 'inline';
}

/**
 * The slot of a bare link that can't be swapped: the note that holds its `[[ ]]`, since the text can't follow
 * into another note. Null once the link is upgraded.
 */
export function chipHolder(relation: Pick<Entity, 'id' | 'linkOrigin'>, roles: readonly RoleWithTarget[]): RoleWithTarget | null {
  if (!isBare(relation)) return null;
  const holds = roles.filter(({ target, targetBlockId }) => !targetBlockId && !!target && extractChips(target.content).some((chip) => chip.relationId === relation.id));
  return holds.find(({ sortOrder }) => sortOrder === 0) ?? holds[0] ?? null; // its first one, as hostSlot in the store
}

/** The role "+ Add node" gives a new member when none is typed. */
export const DEFAULT_ROLE = 'member';

/** The slot "+ Add node" adds: a picked block (`Note#text`) keeps its block, as a chip's link does. */
export function newMemberInput(relationId: string, picked: LinkItem, targetId: string, roleName: string): LinkRoleInput {
  return {
    relationId,
    targetId,
    targetBlockId: picked.kind === 'block' ? picked.block.blockId : null,
    roleName: roleName.trim() || DEFAULT_ROLE,
  };
}

/**
 * Undo of a removed member: the same slot back, under its id. A member deleted meanwhile, or before
 * (a "deleted" row), comes back as an inactive slot and stays deleted.
 */
export function restoredSlot(role: RelationRole): LinkRoleInput {
  const { id, relationId, targetId, targetBlockId, roleName, sortOrder } = role;
  return { id, relationId, targetId, targetBlockId, roleName, sortOrder, allowDeletedTarget: true };
}
