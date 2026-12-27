// Bare-link and board-link predicates shared by the store and the canvas (decisions #152, #153).
import { ROLE_SOURCE, ROLE_TARGET, type Entity, type RelationRole, type ViewPlacement } from './types';

export type BareLinkRow = Pick<Entity, 'kind' | 'deletedAt' | 'linkOrigin'> & { title?: string | null; text?: string | null };
export type BareLinkSlot = Pick<RelationRole, 'roleName' | 'targetBlockId'>;
export type LinkSlot = Pick<RelationRole, 'roleName' | 'targetId' | 'targetBlockId'>;

export const isBareLinkCandidate = (e: BareLinkRow): boolean =>
  e.kind === 'relation' && e.deletedAt == null && e.linkOrigin !== 'inline' && !e.title?.trim() && !e.text?.trim();

export const hasBareLinkSlots = (roles: readonly BareLinkSlot[]): boolean =>
  roles.length === 2 && roles.every((r) => !r.targetBlockId) && roles.some((r) => r.roleName === ROLE_SOURCE) && roles.some((r) => r.roleName === ROLE_TARGET);

export const isListBareLink = (e: BareLinkRow, roles: readonly BareLinkSlot[]): boolean =>
  e.kind === 'relation' && e.deletedAt == null && (e.linkOrigin === 'inline' || (isBareLinkCandidate(e) && hasBareLinkSlots(roles)));

/** Exactly two whole-entity slots: `source` on `sourceId` and `target` on `targetId` (two distinct notes). */
export const isDirectedWholeLink = (roles: readonly LinkSlot[], sourceId: string, targetId: string): boolean =>
  roles.length === 2 && sourceId !== targetId &&
  roles.some((r) => r.roleName === ROLE_SOURCE && r.targetId === sourceId && !r.targetBlockId) &&
  roles.some((r) => r.roleName === ROLE_TARGET && r.targetId === targetId && !r.targetBlockId);

/** A placement with `"hidden": true` in its style keeps that entity (and its edges) off this board. */
export function isHiddenPlacement({ styleJson }: Pick<ViewPlacement, 'styleJson'>): boolean {
  try {
    const s: unknown = JSON.parse(styleJson || '{}');
    return !!s && typeof s === 'object' && !Array.isArray(s) && (s as Record<string, unknown>).hidden === true;
  } catch { return false; }
}
