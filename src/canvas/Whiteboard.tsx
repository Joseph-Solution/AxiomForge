// Center-pane whiteboard (T0.5): the default whiteboard's cards, hubs, and edges, and what a click,
// a drag, a drop or a key does to them. Rendering rules: docs/architecture/canvas.md (pure model in
// ./board.ts, drawn by ./BoardLayer.tsx). Coordinates live in view placements, never on entities.
// Pan and zoom: ./useBoardViewport.ts.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { getDisplayName } from '../core/tiptap';
import type { Entity, ViewPlacement } from '../core/types';
import { cancelDrag } from '../ui/cancelDrag';
import type { RecordUndo } from '../ui/undoHistory';
import { graphStore } from '../store';
import type { DrawLink, NewCard } from '../app/useEntityActions';
import { ContextMenu } from '../ui/ContextMenu';
import { openingOf, type MenuOpening } from '../ui/menu';
import { listRelationName } from '../list/relationNames';
import { UserNotice } from '../ui/notice';
import { useGraphQuery } from '../ui/useGraphQuery';
import { useLatest } from '../ui/useLatest';
import { BoardLayer, type BoardActions } from './BoardLayer';
import { CARD_H, CARD_W, buildBoard, edgeGeometry, isHiddenPlacement, moveNodes, ringAround, type BoardEdge, type BoardLoop, type BoardNode, type Point } from './board';
import { ENTITY_DRAG_TYPE, loadBoardData, placementAt, showOnBoard, withPinned, type ShowRequest } from './boardData';
import { StateChangedError, type PlacementPart } from '../store/interface';
import { FarLayer } from './FarLayer';
import { LinkLayer, type DrawLine } from './LinkLayer';
import { LinkPicker, type LinkPickState } from './LinkPicker';
import { NewNoteTitles } from './NewNoteTitle';
import { gridSpacing, isFar, lineAt, onlyPieces, pieceAt } from './farBoard';
import { dataLoaded, holdAll, shownPlaces, shownSizes, writeFailed, writeLanded, type Dragged, type Pending } from './pending';
import { boardMenuSubject, groupMenu, lineMenu, nodeMenu, spaceMenu, type LineAction, type NodeAction, type SpaceAction } from './boardMenu';
import { placementStep, type PlacementChange } from './placementSteps';
import { removeChanges } from './groupChanges';
import { NO_GROUP, groupOnBoard, outlinedIds, sameIds, toggled, type Group, type Selection } from './selection';
import { ToolSwitch } from './ToolSwitch';
import { useBoardViewport } from './useBoardViewport';
import { useBoardTool, useBoxSelect } from './useBoxSelect';
import { useCardDrag } from './useCardDrag';
import { useNewNotes } from './useNewNotes';
import type { Viewport } from '../ui/viewState';
import { drawnArea, visibleBoard } from './visibleBoard';

const CANVAS_HINT = 'Drag notes from the list · Scroll to pan · Ctrl/⌘+scroll to zoom';

interface WhiteboardProps {
  /** The entity selected in the list (highlighted; offered for "+ Add to board"). */
  selected: Entity | null;
  /** The relation focused in the Inspector (highlighted). */
  focusId: string | null;
  /**
   * Click on a card, or on a relation's hub, edge label, dot, or loop label: selects that entity,
   * so the list, Inspector, and editor follow it, notes and relations alike.
   */
  onSelect: (id: string) => void;
  /** Card double-click. */
  onOpen: (id: string) => void;
  /** Delete from a card's menu: to the Trash, as in the list. */
  onDelete: (entity: { id: string; name: string }, slots?: number) => void;
  onError: (error: unknown) => void;
  onUndoable: RecordUndo;
  /** "New note here": makes the note with its card, and selects it (useEntityActions). */
  onNewNote: (card: NewCard) => Promise<boolean>;
  /** "Link to…": creates or selects a drawn link between two note cards. */
  onLink: (link: DrawLink) => void;
  /** To bring into the middle, once the board is loaded; added if it isn't on it. */
  show: ShowRequest | null;
  /** Raised by each ordinary selection, which ends the group (selection.ts). */
  picks: number;
  /** How many cards the group has, for the Inspector; 0 with none. */
  onGroup: (count: number) => void;
}

/** A right-click menu (docs/architecture/menus.md). */
interface BoardMenu {
  /** What it is for, by its data-board-id; null: the board itself, at `at`. */
  id: string | null;
  at: Point;
  opening: MenuOpening;
  /** A pan or a zoom since would leave it pointing at the wrong place: it closes. */
  viewport: Viewport;
  /** The group, when the menu is for it: a change of the group closes the menu. */
  group: Group | null;
}

const removes = (key: string) => key === 'Delete' || key === 'Backspace';

const loadDefaultBoard = (viewId: string) => loadBoardData(graphStore, viewId);

export function Whiteboard({ selected, focusId, onSelect, onOpen, onDelete, onError, onUndoable, onNewNote, onLink, show, picks, onGroup }: WhiteboardProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  /** Several cards selected together (selection.ts), made at one `picks`: an ordinary selection since ends it. */
  const [group, setGroup] = useState({ at: picks, ids: NO_GROUP });
  const endGroup = useCallback(() => setGroup((g) => (g.ids.size > 0 ? { ...g, ids: NO_GROUP } : g)), []);
  const { viewId, viewport, size, toWorld, center, centerOn, zoomBy, resetZoom, fit, panHandlers, panning } = useBoardViewport(viewportRef, onError, endGroup);
  const data = useGraphQuery(viewId, loadDefaultBoard, onError);
  /** What writes have set that the loaded data doesn't have yet (pending.ts). */
  const [pending, setPending] = useState<Pending>(new Map());
  /** Where the drag in progress has its card; apart from `pending`, so calling it off can't touch that. */
  const [dragged, setDragged] = useState<Dragged | null>(null);
  const shown = useMemo(() => shownPlaces(pending, dragged), [pending, dragged]);
  /** The card, label or loop that has the keyboard focus, or holds what has it. */
  const [focusedId, setFocusedId] = useState<string | null>(null);
  /** The right button has called a drag off: its press opens no menu. */
  const rightSpent = useRef(false);
  const [menu, setMenu] = useState<BoardMenu | null>(null);
  const [linkPick, setLinkPick] = useState<LinkPickState | null>(null);
  const closeLinkPick = useCallback(() => setLinkPick(null), []);

  // Fresh data has what had landed. Adjusted during render, so the board never draws a stale position for a frame.
  const [prunedFor, setPrunedFor] = useState(data);
  if (data !== prunedFor) {
    setPrunedFor(data);
    setPending(dataLoaded(pending));
  }

  // Built when the data changes. A drag only moves nodes on it; an automatic hub being dragged is
  // built once as if placed, which it will be.
  const pinned = useMemo(() => {
    const placed = new Set(data?.placements.map((p) => p.entityId));
    return JSON.stringify([...shown.keys()].filter((id) => !placed.has(id)));
  }, [data, shown]);
  const built = useMemo(() => (data ? buildBoard(withPinned(data, JSON.parse(pinned) as string[])) : null), [data, pinned]);
  const sizes = useMemo(() => shownSizes(pending, dragged), [pending, dragged]);
  const board = useMemo(() => built && moveNodes(built, shown, sizes), [built, shown, sizes]);
  const nodesById = useMemo(() => new Map(board?.nodes.map((n) => [n.id, n]) ?? []), [board]);
  const members = useMemo(() => groupOnBoard(group.at === picks ? group.ids : NO_GROUP, nodesById), [group, picks, nodesById]);
  const outlined = useMemo(() => outlinedIds(members, selected?.id, focusId), [members, selected?.id, focusId]);
  useEffect(() => {
    onGroup(members.size);
    return () => onGroup(0);
  }, [members.size, onGroup]);

  /** A group, or the one card to select in the ordinary way. */
  const choose = ({ ids, select }: Selection) => {
    setGroup({ at: picks, ids });
    if (select) onSelect(select);
  };
  const selectedCard = selected && nodesById.has(selected.id) ? selected.id : null;
  const [tool, setTool] = useBoardTool();
  const boxing = useBoxSelect({ tool, nodes: board?.nodes, members, selected: selectedCard, choose, onClick: endGroup, rightSpentRef: rightSpent, outlined, selectedId: selected?.id, focusId, viewport, size, toWorld, panHandlers, panning });
  const { box, cancel: cancelBox } = boxing;

  // Only what is in view, or near it, is drawn (docs/architecture/canvas.md#large-boards).
  const { left, top, right, bottom } = drawnArea(viewport, size ?? { width: 0, height: 0 });
  const drawn = useMemo(() => {
    if (!board) return null;
    const keep = new Set([dragged?.id, focusedId].filter((id) => id != null));
    return visibleBoard(board, nodesById, { left, top, right, bottom }, keep);
  }, [board, nodesById, left, top, right, bottom, dragged?.id, focusedId]);

  // A large board zoomed far out is painted (docs/architecture/canvas.md#zoomed-far-out). Only what is being used is
  // an element over it: the piece under the pointer (a drag holds on to it), the focused one and the one with the menu. So
  // a click, a drag, a key or a menu is what it is on the elements.
  const [font] = useState(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
  const [canPaint, setCanPaint] = useState(true);
  const cannotPaint = useCallback(() => setCanPaint(false), []);
  const far = canPaint && board !== null && isFar(viewport.k, board);
  const [pointedId, setPointedId] = useState<string | null>(null);
  const menuId = menu?.id ?? null;
  const elements = useMemo(() => {
    if (!drawn || !far) return drawn;
    return onlyPieces(drawn, new Set([dragged?.id, pointedId, focusedId, menuId].filter((id) => id != null)));
  }, [drawn, far, dragged?.id, pointedId, focusedId, menuId]);

  /**
   * Every change to the board is one write and one undo step (docs/architecture/undo.md). A step
   * whose result the user may not see (a card gone) shows a toast.
   */
  const place = useCallback(
    (changes: PlacementChange[], text: { label: string; what: string }, { toast = false } = {}) => {
      if (drag.current) cancelDrag(); // a card drag must not write over this, or after it. A box holds no card
      const written = graphStore.setPlacements(viewId!, changes);
      onUndoable(placementStep(graphStore, viewId!, changes, written, text), written, { toast });
      return written.catch((error: unknown) => {
        // Refused for a card a change found off the board: the only thing these writes check, but for add's.
        if (!(error instanceof StateChangedError) || changes.some((c) => 'expect' in c)) throw error;
        throw new UserNotice(`A card is no longer on the board, so ${text.what} wasn’t saved.`);
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- drag is a ref, declared below: the same one for good
    [viewId, onUndoable],
  );
  /**
   * The board names what it sets (`only`), and `adds` for a write that puts a card on the board. Whether the
   * card is there already is the store's to say, never the loaded data's, which may be behind.
   */
  const putting = (placement: ViewPlacement, only: readonly PlacementPart[] = ['at', 'style']): PlacementChange => ({ entityId: placement.entityId, placement, only, adds: true });

  /**
   * Adds a card the board doesn't show, only if the store has what the board believes (its hidden placement, or
   * none): the board may be behind, after an Undo not read yet. Refused, it reads what is stored: a card there
   * after all is what was asked for (its stored placements are returned), else it tries once more with that.
   */
  const add = async (change: PlacementChange, text: { label: string; what: string }, options?: { toast: boolean }) => {
    const { entityId } = change;
    const attempt = (believed: readonly ViewPlacement[]) => place([{ ...change, expect: believed.find((p) => p.entityId === entityId) ?? null }], text, options);
    try {
      await attempt(data?.placements ?? []);
    } catch (error) {
      if (!(error instanceof StateChangedError)) throw error;
      const stored = await graphStore.getPlacements(viewId!);
      if (stored.some((p) => p.entityId === entityId && !isHiddenPlacement(p))) return stored;
      await attempt(stored);
    }
  };

  // ------------------------------------------------------------ nodes: drag, click
  /** Adds a card to the group or takes it out (Ctrl/⌘ or Shift+click, Space). */
  const toggle = (id: string) => choose(toggled(members, id, selectedCard));
  /** A link asked for by name or by drag: it ends the group, and a group chosen while it is being saved stays. */
  const isGrouped = useLatest(members.size > 0);
  const linkNotes = (link: DrawLink) => {
    endGroup();
    isGrouped.current = false;
    onLink({ ...link, keeps: () => !isGrouped.current });
  };
  const drawLineRef = useRef<DrawLine | null>(null);
  /** The id of what the page shows at a point: of the element there, or on a painted board itself of the piece painted there. */
  const pieceOn = (element: Element | null, at: Point | null) =>
    element?.closest<HTMLElement>('[data-board-id]')?.dataset.boardId ?? (far && drawn && at && element === viewportRef.current ? pieceAt(drawn, at) : null);
  const openLinkPick = (sourceId: string, handle: Element) => setLinkPick({ sourceId, anchor: handle.getBoundingClientRect(), viewport });
  const { drag, takeHold, onNodeDown, onNodeMove, onNodeUp, resize } = useCardDrag({
    ...{ viewId, toWorld, placements: data?.placements, nodesById, members, place, setDragged, setPending, cancelBox, rightSpentRef: rightSpent, onError },
    ...{ boardRef: viewportRef, drawLineRef, onLink: linkNotes, onLinkPress: openLinkPick, pieceOn, busy: () => box.current !== null || panning() },
    // A plain click ends the group now, not when its selection has been read.
    onClick: (id, toggles) => (toggles ? toggle(id) : (endGroup(), onSelect(id))),
  });

  /**
   * ×, Delete and the menu: take cards and hubs off the board (the entities are kept) in one write and one undo step,
   * with Undo. Undo puts back the placements as the store had them (pinned, or none for an automatic hub), even if a
   * just-finished move hasn't reloaded yet.
   */
  const removeFromBoard = (nodes: readonly BoardNode[]) => {
    if (!viewId) return;
    viewportRef.current?.focus({ preventScroll: true }); // the card may go: the next key is still the board's
    const left = nodes.filter((n) => !pending.get(n.id)?.removed);
    const changes = removeChanges(viewId, left, data?.placements ?? []);
    if (changes.length === 0) return;
    const one = left.length === 1 ? left[0] : null;
    const name = one ? `“${one.label}”` : `${changes.length} cards`;
    const text = one?.hideOnRemove
      ? { label: `Hid ${name} on the board`, what: `hiding ${name}` }
      : { label: `Removed ${name} from the board`, what: `the removal of ${name} from the board` };
    const write = place(changes, text, { toast: true });
    setPending((current) => holdAll(current, 'removed', changes.map((c) => [c.entityId, true] as const), write));
    write.then(
      () => setPending((current) => writeLanded(current, write)),
      (error: unknown) => {
        setPending((current) => writeFailed(current, write));
        onError(error);
      },
    );
  };
  /** Delete for the group: nothing on a held key's repeat, nor while a card is dragged or a box is drawn. */
  const removeGroup = (repeat: boolean) => {
    if (!repeat && !drag.current && !box.current) removeFromBoard([...members].flatMap((id) => nodesById.get(id) ?? []));
  };

  // Bubbling: an Escape that calls a drag off or closes a menu never gets here.
  const deleteGroup = useLatest(removeGroup);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as Element;
      if (event.key === 'Escape') {
        if (!target.closest?.('input, textarea, [contenteditable="true"]')) endGroup();
        // On the board itself. A focused card has its own keys (onNodeKey).
      } else if (removes(event.key) && target === viewportRef.current) deleteGroup.current(event.repeat);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [endGroup, deleteGroup]);

  const onNodeKey = (event: KeyboardEvent<HTMLDivElement>, node: BoardNode) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' && !event.repeat) onSelect(node.id);
    else if (event.key === ' ') {
      event.preventDefault();
      if (!event.repeat) toggle(node.id);
    } else if (removes(event.key)) {
      if (members.has(node.id)) removeGroup(event.repeat);
      else removeFromBoard([node]);
    }
  };

  /** `+N hidden`: drop the hub's off-board members on a ring around it. */
  const showHidden = (hub: BoardNode) => {
    if (!viewId || !data) return;
    const kinds = new Map<string, Entity['kind']>();
    for (const { roles } of data.relations) for (const r of roles) if (r.target) kinds.set(r.targetId, r.target.kind);
    const spots = ringAround(hub, hub.hidden.length); // card top-left corners
    const changes = hub.hidden.map((id, i) =>
      putting(placementAt(viewId, { id, kind: kinds.get(id) ?? 'note' }, { x: spots[i].x + CARD_W / 2, y: spots[i].y + CARD_H / 2 })),
    );
    // An automatic hub is pinned where it is, so it doesn't jump to the new members' centroid. One pinned
    // already keeps all it has.
    if (!hub.placed) changes.push(putting({ viewId, entityId: hub.id, x: Math.round(hub.x), y: Math.round(hub.y), styleJson: '{}' }, []));
    const text = { label: `Showed the hidden members of “${hub.label}”`, what: `showing the hidden members of “${hub.label}”` };
    place(changes, text).catch(onError);
  };

  /** Show an upgraded 2-node link as a hub card at its label. */
  const expand = (edge: BoardEdge, at: Point) => {
    const text = { label: `Showed “${edge.label || 'the link'}” as a hub card`, what: `showing “${edge.label || 'the link'}” as a hub card` };
    if (viewId) place([putting(placementAt(viewId, { id: edge.relationId, kind: 'relation' }, at))], text).catch(onError);
  };

  // ------------------------------------------------------------ the pointer on a painted board
  /** Where the pointer is over the board, on the page. */
  const pointer = useRef<Point | null>(null);
  const pointAt = () => {
    const at = pointer.current;
    setPointedId(far && drawn && at ? pieceAt(drawn, toWorld(at.x, at.y)) : null);
  };
  // A painted card can come under a pointer that rests, by an undo say, and the browser sends no move for it.
  useLayoutEffect(() => {
    if (!drag.current && !box.current) pointAt(); // a box adds no element but itself
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when what is under the pointer can change
  }, [far, drawn, viewport]);
  const onPointerMoved = (event: PointerEvent) => {
    pointer.current = { x: event.clientX, y: event.clientY };
    if (event.buttons === 0) pointAt();
  };
  const onPointerLeft = () => {
    pointer.current = null;
    setPointedId(null);
  };
  /**
   * A press on a painted piece with no element there yet: a finger, or a mouse pressed as soon as it is there. The
   * element is made first, then pressed as any other.
   */
  const onPointerPressed = (event: PointerEvent) => {
    if (!far || !drawn || event.button !== 0 || (event.target as HTMLElement).closest('[data-board-id], .new-note')) return;
    const id = pieceAt(drawn, toWorld(event.clientX, event.clientY));
    if (!id) return; // the bare board: a pan
    event.stopPropagation();
    pointer.current = { x: event.clientX, y: event.clientY };
    event.preventDefault(); // the mouse events of this press would take the focus back to the board
    flushSync(() => setPointedId(id));
    const element = viewportRef.current!.querySelector<HTMLElement>(`[data-board-id="${CSS.escape(id)}"]`);
    if (!element) return;
    (element.matches('.edge-label') ? element.querySelector('button')! : element).focus({ preventScroll: true });
    const node = nodesById.get(id);
    if (node) takeHold(event, node, element);
  };

  // ------------------------------------------------------------ drop from the list
  const onDragOver = (event: DragEvent) => {
    // Until the cards are there, one already on the board is unknown: a drop would move it.
    if (!board || !event.dataTransfer.types.includes(ENTITY_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onDrop = (event: DragEvent) => {
    const raw = event.dataTransfer.getData(ENTITY_DRAG_TYPE);
    if (!raw || !board || !viewId) return;
    event.preventDefault();
    try {
      const dropped = JSON.parse(raw) as Pick<Entity, 'id' | 'kind'> & { name?: string };
      // Dropping a node that is already on the board moves it (keeping its size and style).
      const existing = data?.placements.find((p) => p.entityId === dropped.id);
      const name = `“${dropped.name ?? nodesById.get(dropped.id)?.label ?? ''}”`;
      const text = nodesById.get(dropped.id)?.placed
        ? { label: `Moved ${name}`, what: `the move of ${name}` }
        : { label: `Added ${name} to the board`, what: `adding ${name} to the board` };
      place([putting(placementAt(viewId, dropped, toWorld(event.clientX, event.clientY), existing))], text).catch(onError);
    } catch (e) {
      onError(e);
    }
  };

  const selectedOnBoard = selected ? nodesById.get(selected.id)?.placed === true : false;
  const canAddSelected = board && selected && selected.deletedAt == null && !selectedOnBoard && viewId;
  const addSelected = (at: Point) => {
    endGroup(); // + Add is an ordinary action on the selected card
    if (!selected || !viewId) return;
    const name = `“${getDisplayName(selected)}”`;
    // One hidden on this board keeps its size and style, as when it is dropped.
    const existing = data?.placements.find((p) => p.entityId === selected.id);
    add(putting(placementAt(viewId, selected, at, existing)), { label: `Added ${name} to the board`, what: `adding ${name} to the board` }).catch(onError);
  };

  /** Show on the whiteboard, from the list (boardData.ts). What it adds is a change like any other, with its Undo. */
  const showEntity = useLatest((request: ShowRequest) => {
    const { at, placement, hidden } = showOnBoard(viewId!, request, data!, board!, center());
    centerOn(at);
    if (!placement) return;
    const name = `“${request.name}”`;
    const text = hidden ? { label: `Showed ${name} on the board`, what: `showing ${name} on the board` } : { label: `Added ${name} to the board`, what: `adding ${name} to the board` };
    // Found there after all: bring it into the middle, not the spot that was chosen for a new one.
    // One hidden on this board is shown where it is stored: only its style changes.
    add(putting(placement, hidden ? ['style'] : undefined), text, { toast: true })
      .then((stored) => stored && centerOn(showOnBoard(viewId!, request, { placements: stored }, board!, center()).at))
      .catch(onError);
  });
  const loaded = board !== null && viewId !== null && size !== null;
  useEffect(() => {
    if (show && loaded) showEntity.current(show);
  }, [show, loaded, showEntity]);

  const newNotes = useNewNotes({ viewId, grouped: members.size > 0, onCreate: onNewNote, onError });

  // ------------------------------------------------------------ right-click menus
  const current = menu && menu.viewport === viewport && (!menu.group || sameIds(menu.group, members));
  const subject = current && board ? boardMenuSubject(menu.id, board) : null;
  if (menu && !subject) setMenu(null); // closed for good: it must not open again if an undo brings the card back
  const closeMenu = useCallback(() => setMenu(null), []);
  const nearMenu = useCallback(() => viewportRef.current, []);
  const onContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    // A card or the board is being dragged with another button: that goes on, and nothing is asked.
    if (!board || drag.current || box.current?.moved || event.buttons & ~2) return;
    setLinkPick(null);
    // The Menu key on the area: the board's menu, for the middle of the view.
    const at = event.button === -1 ? center() : toWorld(event.clientX, event.clientY);
    const id = pieceOn(event.target as Element, event.button === -1 ? null : at) ?? (event.button !== -1 && drawn && event.target === viewportRef.current ? lineAt(drawn, at, 6 / viewport.k) : null);
    setMenu({ id, at, opening: openingOf(event), viewport, group: id !== null && members.has(id) ? members : null });
  };
  const onNodeAction = (node: BoardNode, action: NodeAction) => {
    if (action === 'open') onOpen(node.id);
    else if (action === 'inspect') onSelect(node.id);
    else if (action === 'link-to' && menu) setLinkPick({ sourceId: node.id, anchor: menu.opening.anchor, viewport });
    else if (action === 'show-hidden') showHidden(node);
    else if (action === 'remove') removeFromBoard([node]);
    else if (action === 'default-size') resize(node, {});
    else onDelete({ id: node.id, name: node.label });
  };
  const deleteLink = (id: string) => {
    const found = data?.relations.find((r) => r.relation.id === id);
    if (!found) return;
    endGroup(); // the Delete key must find nothing to act on
    viewportRef.current?.focus({ preventScroll: true }); // the line goes: Ctrl+Z is the board's
    onDelete({ id, name: listRelationName(found.relation, found.roles) }, 2); // 2: not if it is a hub by now
  };
  const onLineAction = (line: BoardEdge | BoardLoop, action: LineAction) => {
    if (action === 'open') onOpen(line.relationId);
    else if (action === 'inspect') onSelect(line.relationId);
    else if (action === 'delete') deleteLink(line.relationId);
    else if ('from' in line) expand(line, edgeGeometry(nodesById.get(line.from)!, nodesById.get(line.to)!, line.bend).mid);
  };
  const onSpaceAction = (action: SpaceAction) => {
    if (action === 'new') {
      endGroup();
      newNotes.start(menu!.at);
    } else if (action === 'add') addSelected(menu!.at);
    else if (action === 'fit') fit(board?.nodes ?? []);
    else resetZoom();
  };

  // The same functions for as long as the board shows, so drawing a card again is never their doing.
  const handlers = useLatest<BoardActions>({
    select: onSelect,
    open: onOpen,
    nodeDown: onNodeDown,
    nodeMove: onNodeMove,
    nodeUp: onNodeUp,
    nodeKey: onNodeKey,
    linkFrom: (node, handle) => openLinkPick(node.id, handle),
    remove: (node) => removeFromBoard([node]),
    showHidden,
    expand,
  });
  const actions = useMemo<BoardActions>(
    () => ({
      select: (id) => handlers.current.select(id),
      open: (id) => handlers.current.open(id),
      nodeDown: (event, node) => handlers.current.nodeDown(event, node),
      nodeMove: (event) => handlers.current.nodeMove(event),
      nodeUp: (event, node) => handlers.current.nodeUp(event, node),
      nodeKey: (event, node) => handlers.current.nodeKey(event, node),
      linkFrom: (node, handle) => handlers.current.linkFrom(node, handle),
      remove: (node) => handlers.current.remove(node),
      showHidden: (hub) => handlers.current.showHidden(hub),
      expand: (edge, at) => handlers.current.expand(edge, at),
    }),
    [handlers],
  );
  const onFocus = (event: FocusEvent<HTMLDivElement>) =>
    setFocusedId(event.target.closest<HTMLElement>('[data-board-id]')?.dataset.boardId ?? null);

  return (
    <section className="pane canvas-pane" aria-label="Whiteboard">
      <div className="canvas-toolbar">
        <ToolSwitch tool={tool} onPick={setTool} />
        <span className="muted small canvas-hint" title={CANVAS_HINT}>
          {CANVAS_HINT}
        </span>
        {canAddSelected && (
          <button className="ghost small canvas-add" onClick={() => addSelected(center())} title={`Add “${getDisplayName(selected)}” to the board`}>
            + Add “{getDisplayName(selected)}”
          </button>
        )}
        <div className="zoom-controls">
          <button className="ghost small" onClick={() => zoomBy(1 / 1.2)} aria-label="Zoom out">
            −
          </button>
          <button className="ghost small zoom-level" onClick={resetZoom} title="Reset zoom">
            {Math.round(viewport.k * 100)}%
          </button>
          <button className="ghost small" onClick={() => zoomBy(1.2)} aria-label="Zoom in">
            +
          </button>
          <button className="ghost small" disabled={!board} onClick={() => fit(board?.nodes ?? [])}>
            Fit
          </button>
        </div>
      </div>

      <div
        ref={viewportRef}
        tabIndex={-1} // by a press: the focus is then on the board, not on nothing
        className={`canvas-viewport${tool === 'select' ? ' selecting' : ''}`}
        {...boxing.handlers}
        onPointerMoveCapture={onPointerMoved}
        onPointerLeave={onPointerLeft}
        onPointerDownCapture={onPointerPressed}
        onDragStart={(event) => event.preventDefault()} // the browser's own drag, of selected text, would take the pointer
        onDragOver={onDragOver}
        onDrop={onDrop}
        onContextMenu={onContextMenu}
        style={{ backgroundPosition: `${viewport.x}px ${viewport.y}px`, backgroundSize: `${gridSpacing(viewport.k)}px ${gridSpacing(viewport.k)}px` }}
      >
        {far && drawn && size && (
          <FarLayer drawn={drawn} viewport={viewport} size={size} outlined={boxing.outlined} onUnavailable={cannotPaint} />
        )}
        <div
          className={`canvas-world${far ? ' far' : ''}`}
          style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.k})`, '--zoom': viewport.k } as CSSProperties}
          onFocus={onFocus}
          onBlur={() => setFocusedId(null)}
        >
          {elements && size && <BoardLayer drawn={elements} outlined={boxing.outlined} members={members} menuId={menuId} far={far} font={font} actions={actions} />}
        </div>

        {boxing.rect && <div className="select-box" style={boxing.rect} />}
        <LinkLayer drawRef={drawLineRef} nodesById={nodesById} viewport={viewport} />

        {board && board.nodes.length === 0 && (
          <div className="canvas-empty muted">
            <p>Drag notes or relations from the list onto the board, or right-click it for a new note.</p>
          </div>
        )}
        {size && <NewNoteTitles notes={newNotes.notes} viewport={viewport} size={size} font={font} nodes={nodesById} placements={data?.placements} board={viewportRef} onDone={newNotes.done} />}
      </div>

      {menu?.group && subject?.kind === 'node' && (
        <ContextMenu opening={menu.opening} near={nearMenu} onClose={closeMenu} label={`Menu of ${members.size} cards`} items={groupMenu(members.size)} onPick={(action) => (action === 'remove' ? removeGroup(false) : endGroup())} />
      )}
      {menu && !menu.group && subject?.kind === 'node' && (
        <ContextMenu opening={menu.opening} near={nearMenu} onClose={closeMenu} label={`Menu of ${subject.node.label}`} items={nodeMenu(subject.node)} onPick={(action) => onNodeAction(subject.node, action)} />
      )}
      {menu && subject?.kind === 'edge' && (
        <ContextMenu opening={menu.opening} near={nearMenu} onClose={closeMenu} label={`Menu of ${subject.edge.label || 'the link'}`} items={lineMenu(subject.edge.expandable)} onPick={(action) => onLineAction(subject.edge, action)} />
      )}
      {menu && subject?.kind === 'loop' && (
        <ContextMenu opening={menu.opening} near={nearMenu} onClose={closeMenu} label={`Menu of ${subject.loop.label || 'the self-link'}`} items={lineMenu(false, subject.loop.deletable)} onPick={(action) => onLineAction(subject.loop, action)} />
      )}
      {menu && subject?.kind === 'space' && <ContextMenu opening={menu.opening} near={nearMenu} onClose={closeMenu} label="Menu of the whiteboard" items={spaceMenu(!!canAddSelected)} onPick={onSpaceAction} />}
      {linkPick && viewId && board && <LinkPicker pick={linkPick} nodes={board.nodes} nodesById={nodesById} viewId={viewId} viewport={viewport} far={far} boardRef={viewportRef} near={nearMenu} onDone={closeLinkPick} onLink={linkNotes} />}
    </section>
  );
}
