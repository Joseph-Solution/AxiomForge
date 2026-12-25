// Backlinks: every active relation the entity holds a slot in, split into binary links and
// N-ary relations. Names open that node; ⋯ (or an N-ary relation's name) inspects the relation.
// A right-click on a row opens its menu (inspectorMenu.ts, docs/architecture/menus.md).
// A deleted member stays listed (the relation keeps its slot) but is marked "deleted".

import { useCallback, useRef, useState, type MouseEvent } from 'react';
import type { Entity } from '../core/types';
import type { EntityRelationsResult, RoleWithTarget } from '../store';
import { ContextMenu } from '../ui/ContextMenu';
import { openingOf, overSelectedText, type MenuOpening } from '../ui/menu';
import { binaryEnds, groupConnections, linkedBlockLabel, memberName, relationName, type Connection, type LinkDirection } from './connections';
import { connectionMenu, connectionSubject, type ConnectionAction } from './inspectorMenu';

interface ConnectionsListProps {
  entity: Entity;
  results: EntityRelationsResult[];
  onInspect: (relationId: string) => void;
  /** Open a node; with a block, show that block (a block link). */
  onOpen: (id: string, blockId?: string | null) => void;
}

const ARROWS: Record<LinkDirection, { glyph: string; label: string }> = {
  in: { glyph: '←', label: 'Links here' },
  out: { glyph: '→', label: 'Links to' },
  self: { glyph: '↻', label: 'Self-link' },
  other: { glyph: '⟷', label: 'Related' },
};

export function ConnectionsList({ entity, results, onInspect, onOpen }: ConnectionsListProps) {
  const { binary, nary } = groupConnections(entity.id, results);
  const isRelation = entity.kind === 'relation';
  const lists = useRef<HTMLDivElement>(null);
  /** The right-click menu, by the ids of what it is for. */
  const [menu, setMenu] = useState<{ relationId: string; roleId: string | null; opening: MenuOpening } | null>(null);
  const subject = menu && connectionSubject(menu, entity, [...binary, ...nary]);
  if (menu && !subject) setMenu(null); // closed for good
  const closeMenu = useCallback(() => setMenu(null), []);
  const nearMenu = useCallback(() => lists.current, []);
  if (isRelation && results.length === 0) return null; // relations rarely belong to other relations

  const onContextMenu = (event: MouseEvent) => {
    const clicked = event.target as Element;
    const relationId = clicked.closest<HTMLElement>('li[data-relation-id]')?.dataset.relationId;
    if (!relationId || overSelectedText(event)) return;
    event.preventDefault();
    const roleId = clicked.closest<HTMLElement>('[data-role-id]')?.dataset.roleId ?? null;
    setMenu({ relationId, roleId, opening: openingOf(event) });
  };
  const onPick = (action: ConnectionAction) => {
    if (action === 'inspect') onInspect(subject!.relationId);
    else if (action === 'show-block') onOpen(entity.id, subject!.blockId);
    else onOpen(subject!.opens.id, subject!.opens.blockId);
  };
  /** Outlined while its menu is open. */
  const asked = (relationId: string) => (menu?.relationId === relationId ? { roleId: menu.roleId } : null);

  return (
    <div className="connections" ref={lists} onContextMenu={onContextMenu}>
      {menu && subject && <ContextMenu label={`Menu of ${subject.name}`} opening={menu.opening} near={nearMenu} items={connectionMenu(subject)} onPick={onPick} onClose={closeMenu} />}
      <section className="inspector-section" aria-label="Binary links">
        <h3 className="section-title">
          {isRelation ? 'Member of: links' : 'Binary links'} <span className="count">{binary.length}</span>
        </h3>
        {binary.length === 0 ? (
          <p className="muted small">{isRelation ? 'None.' : 'No links yet. Type [[ in a note to link it.'}</p>
        ) : (
          <ul className="connection-list">
            {binary.map((c) => (
              <BinaryRow key={c.relation.id} connection={c} asked={asked(c.relation.id)} self={entity} onInspect={onInspect} onOpen={onOpen} />
            ))}
          </ul>
        )}
      </section>
      <section className="inspector-section" aria-label="N-ary relations">
        <h3 className="section-title">
          {isRelation ? 'Member of: relations' : 'N-ary relations'} <span className="count">{nary.length}</span>
        </h3>
        {nary.length === 0 ? (
          <p className="muted small">None. Click a [[ ]] chip and add a node to make one.</p>
        ) : (
          <ul className="connection-list">
            {nary.map((c) => (
              <NaryRow key={c.relation.id} connection={c} asked={asked(c.relation.id)} onInspect={onInspect} onOpen={onOpen} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

interface RowProps {
  connection: Connection;
  /** Its menu is open: for the row, or for one member in it. */
  asked: { roleId: string | null } | null;
  onInspect: (relationId: string) => void;
  onOpen: (id: string, blockId?: string | null) => void;
}

/** A member's name, marked like the Inspector's member list when it is deleted or missing. */
function MemberName({ role }: { role: Pick<RoleWithTarget, 'target' | 'active' | 'targetBlockId'> }) {
  return (
    <>
      <span className={role.active ? undefined : 'member-deleted'}>{memberName(role)}</span>
      {!role.active && role.target && <span className="badge-deleted"> deleted</span>}
    </>
  );
}

function BinaryRow({ connection, asked, self, onInspect, onOpen }: RowProps & { self: Entity }) {
  const { relation, direction } = connection;
  const arrow = ARROWS[direction];
  // An incoming link to one block of this note (`mineToBlock`): which block.
  const { other, otherId, shown, mineToBlock } = binaryEnds(connection, self);
  const otherName = memberName(shown);
  const title = relation.title?.trim();
  const myBlock = mineToBlock ? linkedBlockLabel(self, mineToBlock.targetBlockId) : null;
  return (
    <li className={asked ? 'connection-row menu-target' : 'connection-row'} data-relation-id={relation.id}>
      <span className="connection-arrow" title={arrow.label} aria-label={arrow.label}>
        {arrow.glyph}
      </span>
      <span className="connection-text">
        <button
          className="link-button connection-target"
          onClick={() => onOpen(otherId, shown.targetBlockId)}
          disabled={!shown.target}
          title={shown.target ? `Open “${otherName}”` : undefined}
        >
          <MemberName role={shown} />
        </button>
        {myBlock && mineToBlock && (
          <button
            className="link-button connection-block muted small"
            onClick={() => onOpen(self.id, mineToBlock.targetBlockId)}
            title="Show the linked block"
          >
            to {myBlock}
          </button>
        )}
        {title && <span className="connection-title muted small">{title}</span>}
        {direction === 'other' && (
          <span className="muted small">
            {connection.mine[0]?.roleName} ⟷ {other?.roleName}
          </span>
        )}
      </span>
      <button className="icon-button small" onClick={() => onInspect(relation.id)} title="Inspect link" aria-label="Inspect link">
        ⋯
      </button>
    </li>
  );
}

function NaryRow({ connection, asked, onInspect, onOpen }: RowProps) {
  const { relation, roles, mine, others } = connection;
  return (
    <li className={asked && !asked.roleId ? 'connection-row nary menu-target' : 'connection-row nary'} data-relation-id={relation.id}>
      <button className="connection-main" onClick={() => onInspect(relation.id)} title="Click to inspect the relation">
        <span className="connection-arrow" aria-hidden>
          ⬡
        </span>
        <span className="connection-text">
          <span className="connection-title">{relationName(relation, roles)}</span>
          <span className="muted small">as {mine.map((r) => r.roleName).join(', ')}</span>
        </span>
      </button>
      {others.length > 0 && (
        <span className="connection-members">
          {others.map((r) => (
            <button
              key={r.id}
              className={asked?.roleId === r.id ? 'link-button menu-target' : 'link-button'}
              data-role-id={r.id}
              onClick={() => onOpen(r.targetId, r.targetBlockId)}
              disabled={!r.target}
              title={r.target ? `${r.roleName}: open` : undefined}
            >
              <span className="muted">{r.roleName}:</span> <MemberName role={r} />
            </button>
          ))}
        </span>
      )}
    </li>
  );
}
