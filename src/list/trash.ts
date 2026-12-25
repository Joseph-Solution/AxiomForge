// What the Trash view shows, loaded through IGraphStore only.

import { getDisplayName } from '../core/tiptap';
import type { Entity } from '../core/types';
import { memberName } from '../inspector/connections';
import type { IGraphStore, RoleWithTarget } from '../store/interface';

export interface TrashItem {
  entity: Entity;
  name: string;
}

/** An entity's name; a relation with no name or notes of its own reads as its members ("A → B"). */
export function trashName(entity: Entity, roles: readonly RoleWithTarget[]): string {
  const unnamed = !entity.title?.trim() && !entity.plainText?.trim();
  if (!unnamed || roles.length === 0) return getDisplayName(entity);
  return roles.map(memberName).join(roles.length === 2 ? ' → ' : ', ');
}

export async function loadTrash(store: IGraphStore): Promise<TrashItem[]> {
  const entities = await store.listTrash();
  return Promise.all(
    entities.map(async (entity) => ({
      entity,
      name: trashName(entity, entity.kind === 'relation' ? await store.getRelationRoles(entity.id) : []),
    })),
  );
}
