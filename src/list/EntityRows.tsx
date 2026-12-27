// The rows of the entity list: the headings of its groups, its folders and its items (listRows.ts).
// Only those in view are in the page (visibleRows.ts), however many there are. docs/architecture/list.md

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ENTITY_DRAG_TYPE } from '../canvas/dragType';
import { BLOCK_DRAG_TYPE, readBlockDrag, type MoveBlockRequest } from '../editor/blockDrag';
import type { EntitySummary, Folder } from '../core/types';
import { ContextMenu } from '../ui/ContextMenu';
import { openingOf, type MenuOpening } from '../ui/menu';
import { useToday } from '../ui/useToday';
import { formatRelative } from './formatRelative';
import { SPACE_MENU, entityMenu, folderMenu, menuSubject, type EntityAction, type FolderAction, type ListMenuTarget, type SpaceAction } from './listMenu';
import { dateOf, folderTree, listRows, type FolderView, type ListRow, type ListSort } from './listRows';
import { useRelationNames, visibleUntitledRelationIds } from './relationNames';
import { ROW_HEIGHT, visibleRows, type ListViewport } from './visibleRows';

/** A folder dragged in the list. Its id; read only from a drag that started in this list. */
export const FOLDER_DRAG_TYPE = 'application/x-axiomforge-folder';

/** What Move to folder… or a drop moves. */
export type MoveTarget = { kind: 'entity'; entity: EntitySummary } | { kind: 'folder'; folder: Folder };

/** What the list asks of the app for its folders (T1.16). */
export interface FolderActions {
  toggle: (id: string) => void;
  /** Opened while something is dragged over it, so it can go deeper. */
  open: (id: string) => void;
  /** A new note in it. */
  createNote: (folderId: string) => void;
  /** A new folder, at the top level or in another, whose name is then typed. */
  create: (parentId: string | null) => void;
  /** The name typed; null: given up (Esc). */
  rename: (folder: Folder, name: string | null) => void;
  /** Rename… from the keyboard or its button: the name is typed in the row. */
  startRename: (folder: Folder) => void;
  remove: (folder: Folder) => void;
  /** Move to folder…: asks where. */
  pick: (target: MoveTarget) => void;
  /** Dropped on a folder, or on the top level (null). */
  moveTo: (target: MoveTarget, folderId: string | null) => void;
}

interface EntityRowsProps {
  entities: readonly EntitySummary[];
  sort: ListSort;
  folders: FolderView;
  /** A folder whose name is being typed. */
  renamingId: string | null;
  selectedId: string | null;
  /** A note just made: scrolled into view once, wherever the order puts it. */
  newId: string | null;
  emptyText: string;
  /** Below emptyText. */
  emptyAction?: ReactNode;
  onSelect: (id: string) => void;
  /** Opens it in the editor, whichever view is shown. */
  onOpen: (id: string) => void;
  onShowOnBoard: (entity: EntitySummary) => void;
  onCreate: (kind: 'note' | 'relation') => void;
  onDelete: (entity: EntitySummary) => void;
  onPin: (entity: EntitySummary, pinned: boolean) => void;
  /** Blocks dragged by their ⋮⋮ were dropped on a row (not the open note's): move it there. */
  onDropBlock?: (request: MoveBlockRequest) => void;
  folderActions: FolderActions;
}

/** How long something dragged must stay over a closed folder to open it. */
const OPEN_ON_HOVER_MS = 700;

const keyOf = (row: ListRow) => (row.kind === 'item' ? row.entity.id : row.kind === 'folder' ? `folder ${row.folder.id}` : `# ${row.key}`);

export function EntityRows(props: EntityRowsProps) {
  const { entities, sort, folders, renamingId, selectedId, newId, emptyText, emptyAction, onSelect, onOpen, onShowOnBoard, onCreate, onDelete, onPin, onDropBlock, folderActions } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const today = useToday();
  const rows = useMemo(() => listRows(entities, sort, new Date(today), folders), [entities, sort, today, folders]);
  const tree = useMemo(() => folderTree(folders.folders), [folders.folders]);
  /** The items shown: those in closed folders aren't (aria-setsize). */
  const shownItems = useMemo(() => rows.reduce((n, row) => n + Number(row.kind === 'item'), 0), [rows]);
  const [viewport, setViewport] = useState<ListViewport>({ top: 0, height: 800 });
  /** The row last focused (a drag starts with focus too): it stays in the page when scrolled away. */
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  /** The row something is being dragged over ('top': the top-level strip). */
  const [dropKey, setDropKey] = useState<string | null>(null);
  /**
   * A note or folder dragged from this list (a drag's data can't be read before the drop). The drop
   * handlers read the ref, which is current whatever React has drawn yet; the state draws the strip.
   */
  const [dragging, setDragging] = useState<MoveTarget | null>(null);
  const dragged = useRef<MoveTarget | null>(null);
  const startDrag = (target: MoveTarget | null) => {
    dragged.current = target;
    setDragging(target);
  };
  /** The right-click menu (docs/architecture/menus.md), by the id of what it is for. */
  const [menu, setMenu] = useState<{ target: ListMenuTarget; opening: MenuOpening } | null>(null);
  const subject = menu && menuSubject(menu.target, { entities, folders: folders.folders });
  if (menu && !subject) setMenu(null); // closed for good: it must not open again if an undo brings the row back
  const closeMenu = useCallback(() => setMenu(null), []);
  const nearMenu = useCallback(() => scroller.current, []);
  const hover = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  /**
   * Whether a drag over this row is a block it can take. The drag's data can't be read before the
   * drop, but only the open note has a ⋮⋮ to drag from, so its own row is the one that never takes it.
   */
  const takesBlock = (event: React.DragEvent, entity: EntitySummary) =>
    !!onDropBlock && entity.id !== selectedId && entity.kind !== 'doc' && event.dataTransfer.types.includes(BLOCK_DRAG_TYPE);
  /** Whether this note or folder can go in this folder (null: the top level): not where it is, nor inside itself. */
  const fits = (target: MoveTarget, folderId: string | null) => {
    const place = target.kind === 'entity' ? tree.place(target.entity.folderId) : tree.place(target.folder.parentId);
    if (place === folderId) return false;
    if (target.kind === 'entity' || folderId === null) return true;
    for (let at: string | null = folderId; at !== null; at = tree.place(tree.byId.get(at)?.parentId)) if (at === target.folder.id) return false;
    return true;
  };
  const takes = (folderId: string | null) => dragged.current !== null && fits(dragged.current, folderId);

  const measure = () => {
    const { scrollTop, clientHeight } = scroller.current!;
    const next = { top: Math.floor(scrollTop / ROW_HEIGHT), height: clientHeight };
    setViewport((now) => (now.top === next.top && now.height === next.height ? now : next));
  };

  const stopHover = () => {
    if (hover.current) clearTimeout(hover.current.timer);
    hover.current = null;
  };

  /** Something dragged stays over a closed folder: it opens, so the drop can go deeper. */
  const openOnHover = (id: string) => {
    if (hover.current?.id === id) return;
    stopHover();
    hover.current = { id, timer: setTimeout(() => folderActions.open(id), OPEN_ON_HOVER_MS) };
  };

  // A drag that ends anywhere (dropped, or cancelled with Esc) leaves no row marked.
  useEffect(() => {
    const clear = () => {
      setDropKey(null);
      dragged.current = null;
      setDragging(null);
      stopHover();
    };
    // The drop after the list's own handlers have read what was dragged (they run first, at React's root);
    // dragend too, for a drag cancelled or dropped elsewhere. A row moved away meanwhile sends no dragend.
    window.addEventListener('dragend', clear, true);
    window.addEventListener('drop', clear);
    return () => {
      window.removeEventListener('dragend', clear, true);
      window.removeEventListener('drop', clear);
      stopHover();
    };
  }, []);

  useLayoutEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller.current!);
    return () => observer.disconnect();
  }, []);

  // Another order: from its top. The place scrolled to held other rows.
  useLayoutEffect(() => {
    scroller.current!.scrollTop = 0;
  }, [sort]);

  // A note just made, or a folder whose name is to be typed: scrolled into view once.
  const shown = useRef<string | null>(null);
  const reveal = renamingId !== null ? `folder ${renamingId}` : newId;
  useLayoutEffect(() => {
    const index = reveal === null || reveal === shown.current ? -1 : rows.findIndex((row) => keyOf(row) === reveal);
    if (index === -1) return;
    shown.current = reveal;
    const { scrollTop, clientHeight } = scroller.current!;
    const top = index * ROW_HEIGHT;
    if (top < scrollTop || top + ROW_HEIGHT > scrollTop + clientHeight) scroller.current!.scrollTop = top - clientHeight / 2;
  }, [reveal, rows]);

  // A name typed or given up: the focus goes back to its folder's row, wherever that now is.
  const renamed = useRef<string | null>(null);
  useLayoutEffect(() => {
    const was = renamed.current;
    renamed.current = renamingId;
    if (was === null || renamingId !== null) return;
    // Unless the rename ended because the user went somewhere else.
    if (document.activeElement && document.activeElement !== document.body) return;
    scroller.current!.querySelector<HTMLElement>(`li[data-folder="${CSS.escape(was)}"] .entity-row`)?.focus();
  }, [renamingId, rows]);

  const onContextMenu = (event: React.MouseEvent) => {
    const clicked = event.target as HTMLElement;
    if (clicked.closest('input')) return; // a folder's name being typed: the system's menu
    event.preventDefault();
    const { entity, folder } = clicked.closest<HTMLElement>('li')?.dataset ?? {};
    const target: ListMenuTarget = entity ? { kind: 'entity', id: entity } : folder ? { kind: 'folder', id: folder } : { kind: 'space' };
    setMenu({ target, opening: openingOf(event) });
  };

  const onEntityAction = (entity: EntitySummary, action: EntityAction) => {
    if (action === 'open') onOpen(entity.id);
    else if (action === 'show-on-board') onShowOnBoard(entity);
    else if (action === 'move') folderActions.pick({ kind: 'entity', entity });
    else if (action === 'delete') onDelete(entity);
    else onPin(entity, action === 'pin');
  };
  const onFolderAction = (folder: Folder, action: FolderAction) => {
    if (action === 'toggle') folderActions.toggle(folder.id);
    else if (action === 'new-note') folderActions.createNote(folder.id);
    else if (action === 'new-folder') folderActions.create(folder.id);
    else if (action === 'rename') folderActions.startRename(folder);
    else if (action === 'move') folderActions.pick({ kind: 'folder', folder });
    else folderActions.remove(folder);
  };
  const onSpaceAction = (action: SpaceAction) => {
    if (action === 'new-folder') folderActions.create(null);
    else onCreate(action === 'new-note' ? 'note' : 'relation');
  };

  const keep = renamingId !== null ? `folder ${renamingId}` : focusedKey;
  const focused = keep === null ? -1 : rows.findIndex((row) => keyOf(row) === keep);
  const visible = useMemo(() => visibleRows(rows.length, viewport, focused), [rows.length, viewport, focused]);
  const relationNames = useRelationNames(useMemo(() => visibleUntitledRelationIds(rows, visible), [rows, visible]));
  const named = (e: EntitySummary) => { const n = relationNames.get(e.id); return n && n !== e.name ? { ...e, name: n } : e; };
  const menuEntity = menu && subject?.kind === 'entity' ? named(subject.entity) : null;

  const menuProps = { near: nearMenu, onClose: closeMenu };
  /** The row the menu is for is outlined. */
  const isMenus = (kind: 'entity' | 'folder', id: string) => (menu && menu.target.kind === kind && menu.target.id === id ? 'menu-target' : '');

  /** Drop handlers for a place things can be moved to: a folder (opened if `closed`, after a while), or the top level. */
  const dropTo = (key: string, folderId: string | null, closed = false) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!takes(folderId)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (dropKey !== key) setDropKey(key);
      if (closed && folderId !== null) openOnHover(folderId);
    },
    onDragLeave: (event: React.DragEvent) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      setDropKey((now) => (now === key ? null : now));
      stopHover();
    },
    onDrop: (event: React.DragEvent) => {
      const target = dragged.current;
      setDropKey(null);
      stopHover();
      if (!target || !takes(folderId)) return;
      event.preventDefault();
      folderActions.moveTo(target, folderId);
    },
  });

  return (
    <>
      <div className="entity-list" ref={scroller} onScroll={measure} onContextMenu={onContextMenu}>
        {rows.length === 0 && <p className="empty muted">{emptyText}</p>}
        {rows.length === 0 && emptyAction}
        {dragging && fits(dragging, null) && (
          <div className="top-drop-holder">
            <div className={dropKey === 'top' ? 'top-drop drop-target' : 'top-drop'} {...dropTo('top', null)}>
              Move to the top level
            </div>
          </div>
        )}
        <ul style={{ height: rows.length * ROW_HEIGHT }}>
          {visible.map((index) => {
            const row = rows[index];
            const key = keyOf(row);
            const place = { top: index * ROW_HEIGHT, height: ROW_HEIGHT, '--depth': row.depth } as React.CSSProperties;
            if (row.kind === 'header') {
              return (
                <li key={key} className="list-group" role="presentation" style={place}>
                  <h2>{row.label}</h2>
                </li>
              );
            }
            if (row.kind === 'folder') {
              const { folder, open, count } = row;
              return (
                <li
                  key={key}
                  className={['folder-row', key === dropKey ? 'drop-target' : '', isMenus('folder', folder.id)].join(' ').trim()}
                  data-folder={folder.id}
                  style={place}
                  onFocus={() => setFocusedKey(key)}
                  {...dropTo(key, folder.id, !open)}
                >
                  {folder.id === renamingId ? (
                    <FolderNameInput folder={folder} onDone={(name) => folderActions.rename(folder, name)} />
                  ) : (
                    <button
                      className="entity-row"
                      aria-expanded={open}
                      onClick={() => folderActions.toggle(folder.id)}
                      onKeyDown={(event) => {
                        if (event.key === 'F2') {
                          event.preventDefault();
                          folderActions.startRename(folder);
                        } else if ((event.key === 'ArrowRight' && !open) || (event.key === 'ArrowLeft' && open)) {
                          event.preventDefault();
                          folderActions.toggle(folder.id);
                        }
                      }}
                      draggable
                      onDragStart={(event) => {
                        event.dataTransfer.setData(FOLDER_DRAG_TYPE, folder.id);
                        event.dataTransfer.effectAllowed = 'move';
                        startDrag({ kind: 'folder', folder });
                      }}
                    >
                      <Chevron open={open} />
                      <FolderIcon />
                      <span className="entity-name">{folder.name}</span>
                      <span className="entity-time muted" title={`${count} inside`}>
                        {count}
                      </span>
                    </button>
                  )}
                  {folder.id !== renamingId && (
                    <div className="row-actions">
                      <button className="pin-button" onClick={() => folderActions.create(folder.id)} aria-label={`New folder in ${folder.name}`} title="New folder inside">
                        +
                      </button>
                      <button className="pin-button" onClick={() => folderActions.startRename(folder)} aria-label={`Rename ${folder.name}`} title="Rename (F2)">
                        <PencilIcon />
                      </button>
                      <button className="pin-button" onClick={() => folderActions.pick({ kind: 'folder', folder })} aria-label={`Move ${folder.name} to a folder`} title="Move to folder…">
                        <MoveIcon />
                      </button>
                      <button className="icon-button" onClick={() => folderActions.remove(folder)} aria-label={`Delete folder ${folder.name}`} title="Delete the folder (what is in it stays)">
                        ×
                      </button>
                    </div>
                  )}
                </li>
              );
            }
            const { position, path } = row;
            const entity = named(row.entity);
            const pinned = entity.pinnedAt !== null;
            return (
              <li
                key={key}
                className={['item-row', entity.id === selectedId ? 'selected' : '', key === dropKey ? 'drop-target' : '', isMenus('entity', entity.id)].join(' ').trim()}
                data-entity={entity.id}
                style={place}
                aria-setsize={shownItems}
                aria-posinset={position}
                onFocus={() => setFocusedKey(key)}
                onDragOver={(event) => {
                  if (!takesBlock(event, entity)) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  if (dropKey !== key) setDropKey(key);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropKey((now) => (now === key ? null : now));
                }}
                onDrop={(event) => {
                  setDropKey(null);
                  const block = takesBlock(event, entity) ? readBlockDrag(event.dataTransfer) : null;
                  if (!block || block.noteId === entity.id) return;
                  event.preventDefault();
                  onDropBlock?.({ fromId: block.noteId, blockIds: block.blockIds, toId: entity.id });
                }}
              >
                <button
                  className="entity-row"
                  onClick={() => onSelect(entity.id)}
                  draggable
                  onDragStart={(e) => {
                    // Dropped on the whiteboard (canvas/Whiteboard.tsx), or on a folder.
                    e.dataTransfer.setData(ENTITY_DRAG_TYPE, JSON.stringify({ id: entity.id, kind: entity.kind, name: entity.name }));
                    e.dataTransfer.setData('text/plain', entity.name);
                    e.dataTransfer.effectAllowed = 'copyMove';
                    startDrag({ kind: 'entity', entity });
                  }}
                >
                  <span className={`kind kind-${entity.kind}`}>{entity.kind}</span>
                  <span className="entity-name">{entity.name}</span>
                  {path && (
                    <span className="entity-path muted" title={`In ${path}`}>
                      {path}
                    </span>
                  )}
                  <span className="entity-time muted">{formatRelative(dateOf(entity, sort.by))}</span>
                </button>
                <div className="row-actions">
                  <button
                    className="pin-button"
                    // Its row moves away: the second half of a double-click would pin the one that takes its place.
                    onClick={(event) => event.detail <= 1 && onPin(entity, !pinned)}
                    aria-pressed={pinned}
                    aria-label={`Pin ${entity.name}`}
                    title={pinned ? 'Unpin' : 'Pin to the top'}
                  >
                    <PinIcon filled={pinned} />
                  </button>
                  <button className="pin-button" onClick={() => folderActions.pick({ kind: 'entity', entity })} aria-label={`Move ${entity.name} to a folder`} title="Move to folder…">
                    <MoveIcon />
                  </button>
                  <button className="icon-button" onClick={() => onDelete(entity)} aria-label={`Delete ${entity.name}`} title="Delete">
                    ×
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
      {menu && menuEntity && (
        <ContextMenu {...menuProps} opening={menu.opening} label={`Menu of ${menuEntity.name}`} items={entityMenu(menuEntity)} onPick={(action) => onEntityAction(menuEntity, action)} />
      )}
      {menu && subject?.kind === 'folder' && (
        <ContextMenu
          {...menuProps}
          opening={menu.opening}
          label={`Menu of the folder ${subject.folder.name}`}
          items={folderMenu(folders.open.has(subject.folder.id))}
          onPick={(action) => onFolderAction(subject.folder, action)}
        />
      )}
      {menu && subject?.kind === 'space' && <ContextMenu {...menuProps} opening={menu.opening} label="Menu of the list" items={SPACE_MENU} onPick={onSpaceAction} />}
    </>
  );
}

/** The name of a folder, typed in its row. Enter or leaving it keeps it; Esc gives it up. */
function FolderNameInput({ folder, onDone }: { folder: Folder; onDone: (name: string | null) => void }) {
  const done = useRef(false);
  const finish = (name: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(name);
  };
  return (
    <input
      className="folder-name-input"
      defaultValue={folder.name}
      aria-label="Folder name"
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        event.stopPropagation(); // the name's keys, never a shortcut's
        if (event.key === 'Enter') finish(event.currentTarget.value);
        else if (event.key === 'Escape') finish(null);
        else return;
        event.preventDefault();
      }}
      onBlur={({ currentTarget: { value } }) => setTimeout(() => finish(value))} // once the focus has arrived where it goes
    />
  );
}

const ICON = { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round', strokeLinecap: 'round' } as const;

function PinIcon({ filled }: { filled: boolean }) {
  return (
    <svg {...ICON} fill={filled ? 'currentColor' : 'none'}>
      <path d="M5.5 2h5l-.6 4.2 2.3 2.3v1H3.8v-1l2.3-2.3z" />
      <path d="M8 9.5V14" />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg {...ICON} className="folder-icon">
      <path d="M1.8 4.2c0-.6.5-1 1-1h3.1l1.4 1.5h5.9c.6 0 1 .4 1 1v6.4c0 .6-.4 1-1 1H2.8c-.5 0-1-.4-1-1z" />
    </svg>
  );
}

/** A folder with an arrow into it. */
function MoveIcon() {
  return (
    <svg {...ICON}>
      <path d="M1.8 4.2c0-.6.5-1 1-1h3.1l1.4 1.5h5.9c.6 0 1 .4 1 1v6.4c0 .6-.4 1-1 1H2.8c-.5 0-1-.4-1-1z" />
      <path d="M5.5 9h5M8.5 7l2 2-2 2" />
    </svg>
  );
}

function PencilIcon() {
  return (
    <svg {...ICON}>
      <path d="M10.6 2.6l2.8 2.8-7.7 7.7H2.9v-2.8z" />
    </svg>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg {...ICON} className={open ? 'chevron open' : 'chevron'}>
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}
