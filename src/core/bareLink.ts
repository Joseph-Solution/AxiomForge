// Bare-link predicate for list filtering (decision #152): inline [[ ]] link, or active explicit
// relation with no title, no text of its own, and two source/target slots to a whole note or relation.
import { ROLE_SOURCE, ROLE_TARGET, type Entity, type RelationRole } from './types';

export type BareLinkRow = Pick<Entity, 'kind' | 'deletedAt' | 'linkOrigin'> & { title?: string | null; text?: string | null };
export type BareLinkSlot = Pick<RelationRole, 'roleName' | 'targetBlockId'>;

export const isBareLinkCandidate = (e: BareLinkRow): boolean =>
  e.kind === 'relation' && e.deletedAt == null && e.linkOrigin !== 'inline' && !e.title?.trim() && !e.text?.trim();

export const hasBareLinkSlots = (roles: readonly BareLinkSlot[]): boolean =>
  roles.length === 2 && roles.every((r) => !r.targetBlockId) && roles.some((r) => r.roleName === ROLE_SOURCE) && roles.some((r) => r.roleName === ROLE_TARGET);

export const isListBareLink = (e: BareLinkRow, roles: readonly BareLinkSlot[]): boolean =>
  e.kind === 'relation' && e.deletedAt == null && (e.linkOrigin === 'inline' || (isBareLinkCandidate(e) && hasBareLinkSlots(roles)));
