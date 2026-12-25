// Pure lifecycle rules for relations. Single implementation of docs/architecture/lifecycle-rules.md,
// shared by every IGraphStore adapter.

import { extractChips, extractPlainText } from '../core/tiptap';
import { ROLE_SOURCE, ROLE_TARGET, type Entity, type RelationRole } from '../core/types';

export type DeleteCause = 'user' | 'chip' | 'auto';

export function isActive(entity: Pick<Entity, 'deletedAt'> | null | undefined): boolean {
  return !!entity && entity.deletedAt == null;
}

/**
 * Non-blank title, any prop, or notes containing text or a chip, even a broken one.
 * Chip names and labels do not affect this decision.
 */
export function isAnnotated(relation: Entity): boolean {
  if (relation.title?.trim()) return true;
  if (extractPlainText(relation.content).length > 0 || extractChips(relation.content).length > 0) return true;
  return Object.keys(relation.props ?? {}).length > 0;
}

/** Annotated, more than 2 slots, or any role other than `source` / `target`. */
export function isUpgraded(
  relation: Entity,
  roles: ReadonlyArray<Pick<RelationRole, 'roleName'>>,
): boolean {
  return (
    isAnnotated(relation) ||
    roles.length > 2 ||
    roles.some((r) => r.roleName !== ROLE_SOURCE && r.roleName !== ROLE_TARGET)
  );
}

/**
 * Inline `[[ ]]` link that was never upgraded. A bare self-referential link (1 node, 2 slots) is
 * still bare. The store promotes upgraded links to 'explicit', so this also stays false afterwards.
 */
export function isBareLink(
  relation: Entity,
  roles: ReadonlyArray<Pick<RelationRole, 'roleName'>>,
): boolean {
  return (
    relation.kind === 'relation' &&
    relation.linkOrigin === 'inline' &&
    !isUpgraded(relation, roles)
  );
}

/**
 * Evaluated when a relation's active slots decrease.
 * Bare link: delete below 2 active slots. Anything else: delete only when un-annotated and empty.
 */
export function shouldAutoDelete(
  relation: Entity,
  roles: ReadonlyArray<Pick<RelationRole, 'roleName'>>,
  activeSlots: number,
): boolean {
  if (isBareLink(relation, roles)) return activeSlots < 2;
  return !isAnnotated(relation) && activeSlots === 0;
}
