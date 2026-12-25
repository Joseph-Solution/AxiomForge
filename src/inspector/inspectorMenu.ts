// What a right-click in the Inspector offers (T1.17, docs/architecture/menus.md): on a relation's member, and
// on a backlink. Pure. Each action runs what the button for it runs (RelationMembers.tsx, ConnectionsList.tsx).

import type { Entity } from '../core/types';
import type { MenuItem } from '../ui/menu';
import { binaryEnds, memberName, relationName, type Connection } from './connections';

export type MemberAction = 'open' | 'rename' | 'swap' | 'remove';
export type ConnectionAction = 'open' | 'show-block' | 'inspect';

/** `missing`: its target is gone for good. `bare`: removing one end removes the link. `fixed`: it holds the link's chip (chipHolder). */
export function memberMenu({ missing, bare, fixed }: { missing: boolean; bare: boolean; fixed: boolean }): Array<MenuItem<MemberAction>> {
  return [
    { action: 'open', label: 'Open', disabled: missing },
    { action: 'rename', label: 'Rename the role' },
    { action: 'swap', label: 'Swap for another note…', disabled: fixed },
    { action: 'remove', label: bare ? 'Remove the link' : 'Remove from the relation', danger: true, separated: true },
  ];
}

export interface ConnectionSubject {
  kind: 'link' | 'relation' | 'member';
  name: string;
  relationId: string;
  /** What Open opens, and the block it shows. */
  opens: { id: string; blockId?: string | null };
  missing: boolean;
  /** The block of the inspected note that this link points at. */
  blockId: string | null;
}

/** The row or, in an N-ary relation's row, the member (`roleId`) that was clicked, as it is now; null when it is gone, and the menu closes. */
export function connectionSubject(
  { relationId, roleId }: { relationId: string; roleId: string | null },
  self: Entity,
  connections: readonly Connection[],
): ConnectionSubject | null {
  const connection = connections.find(({ relation }) => relation.id === relationId);
  if (!connection) return null;
  if (roleId !== null) {
    const role = connection.others.find(({ id }) => id === roleId);
    return role ? { kind: 'member', name: memberName(role), relationId, opens: { id: role.targetId, blockId: role.targetBlockId }, missing: !role.target, blockId: null } : null;
  }
  if (connection.roles.length !== 2) {
    return { kind: 'relation', name: relationName(connection.relation, connection.roles), relationId, opens: { id: relationId }, missing: false, blockId: null };
  }
  const { otherId, shown, mineToBlock } = binaryEnds(connection, self);
  return { kind: 'link', name: memberName(shown), relationId, opens: { id: otherId, blockId: shown.targetBlockId }, missing: !shown.target, blockId: mineToBlock?.targetBlockId ?? null };
}

/** What a click does comes first: a link's row opens its note, a relation's inspects the relation. */
export function connectionMenu({ kind, missing, blockId }: Pick<ConnectionSubject, 'kind' | 'missing' | 'blockId'>): Array<MenuItem<ConnectionAction>> {
  if (kind === 'relation') {
    return [
      { action: 'inspect', label: 'Inspect the relation' },
      { action: 'open', label: 'Open the relation' },
    ];
  }
  const items: Array<MenuItem<ConnectionAction>> = [{ action: 'open', label: 'Open', disabled: missing }];
  if (blockId !== null) items.push({ action: 'show-block', label: 'Show the linked block' });
  items.push({ action: 'inspect', label: kind === 'link' ? 'Inspect link' : 'Inspect the relation' });
  return items;
}
