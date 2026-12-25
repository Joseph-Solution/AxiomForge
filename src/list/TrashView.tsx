// The Trash, shown in the list pane: restore what was deleted, or delete it permanently.
//
// A permanent delete takes two clicks. Cancel replaces the first button in place (same element), so
// a second click or Enter there cancels. Rows move up when one leaves, so the second half of a
// double-click (detail > 1) is ignored: it would act on the next row. A right-click on an item offers the
// same two (docs/architecture/menus.md).

import { useCallback, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { graphStore } from '../store';
import { ContextMenu } from '../ui/ContextMenu';
import { openingOf, overSelectedText, type MenuOpening } from '../ui/menu';
import { useGraphQuery } from '../ui/useGraphQuery';
import { formatRelative } from './formatRelative';
import { trashMenu, type TrashAction } from './listMenu';
import { loadTrash, type TrashItem } from './trash';

interface TrashViewProps {
  onBack: () => void;
  onRestore: (item: TrashItem) => Promise<void>;
  onPurge: (ids: string[]) => Promise<void>;
  onError: (error: unknown) => void;
}

const ALL = 'all';

export function TrashView({ onBack, onRestore, onPurge, onError }: TrashViewProps) {
  const items = useGraphQuery('trash', () => loadTrash(graphStore), onError);
  /** The item (or ALL) whose permanent delete waits for a second click. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const start = (action: () => Promise<void>) => {
    if (busy) return;
    setConfirming(null);
    setBusy(true);
    void action().finally(() => setBusy(false));
  };
  const run = (action: () => Promise<void>) => (event: MouseEvent) => {
    if (event.detail <= 1) start(action);
  };
  const ask = (id: string | null) => (event: MouseEvent) => {
    if (event.detail <= 1) setConfirming(id);
  };

  const list = useRef<HTMLUListElement>(null);
  /** The right-click menu, by the id of the item it is for. */
  const [menu, setMenu] = useState<{ id: string; opening: MenuOpening } | null>(null);
  const menuItem = menu && items?.find((item) => item.entity.id === menu.id);
  if (menu && !menuItem) setMenu(null); // restored or deleted in another window
  const closeMenu = useCallback(() => setMenu(null), []);
  const nearMenu = useCallback(() => list.current, []);
  /** Asked from the menu: the keyboard's focus goes to the item's Cancel, as it does from its button. */
  const focusCancel = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (confirming === null || focusCancel.current !== confirming) return;
    focusCancel.current = null;
    list.current?.querySelector<HTMLElement>(`li[data-entity="${CSS.escape(confirming)}"] [data-ask]`)?.focus();
  }, [confirming]);
  const onPick = (item: TrashItem, action: TrashAction) => {
    if (action === 'restore') return start(() => onRestore(item));
    focusCancel.current = item.entity.id;
    setConfirming(item.entity.id);
  };

  return (
    <section className="trash" aria-label="Trash">
      <div className="trash-header">
        <button className="link-button" onClick={onBack}>
          ← All notes
        </button>
        <h2 className="trash-title">Trash</h2>
      </div>
      {items && items.length > 0 && (
        <div className="trash-actions trash-empty">
          {confirming === ALL && (
            <button key="purge" className="danger" onClick={run(() => onPurge(items.map((i) => i.entity.id)))}>
              Delete {items.length} forever
            </button>
          )}
          <button key="ask" className="ghost" onClick={ask(confirming === ALL ? null : ALL)}>
            {confirming === ALL ? 'Cancel' : 'Empty Trash'}
          </button>
        </div>
      )}
      <ul className="trash-list" ref={list}>
        {items?.length === 0 && <li className="muted trash-none">The Trash is empty.</li>}
        {items?.map((item) => {
          const { id, kind, deletedAt } = item.entity;
          const asked = confirming === id;
          return (
            <li
              key={id}
              data-entity={id}
              className={menu?.id === id ? 'menu-target' : undefined}
              onContextMenu={(event) => {
                if (overSelectedText(event)) return;
                event.preventDefault();
                setMenu({ id, opening: openingOf(event) });
              }}
            >
              <div className="trash-row">
                <span className={`kind kind-${kind}`}>{kind}</span>
                <span className="trash-name" title={item.name}>
                  {item.name}
                </span>
                <span className="entity-time muted">{formatRelative(deletedAt!)}</span>
              </div>
              <div className="trash-actions">
                {asked ? (
                  <button key="purge" className="danger" onClick={run(() => onPurge([id]))} aria-label={`Delete ${item.name} forever`}>
                    Delete forever
                  </button>
                ) : (
                  <button key="restore" className="ghost" onClick={run(() => onRestore(item))} aria-label={`Restore ${item.name}`}>
                    Restore
                  </button>
                )}
                <button
                  key="ask"
                  data-ask
                  className="ghost"
                  onClick={ask(asked ? null : id)}
                  aria-label={asked ? 'Cancel' : `Delete ${item.name} permanently…`}
                >
                  {asked ? 'Cancel' : 'Delete…'}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {menu && menuItem && (
        <ContextMenu
          label={`Menu of ${menuItem.name}`}
          opening={menu.opening}
          near={nearMenu}
          items={trashMenu(busy)}
          onPick={(action) => onPick(menuItem, action)}
          onClose={closeMenu}
        />
      )}
    </section>
  );
}
