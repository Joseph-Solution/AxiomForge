// Center-pane whiteboard (T0.5): the default whiteboard's cards, hubs, and edges, and what a click,
// a drag, a drop or a key does to them. Rendering rules: docs/architecture/canvas.md (pure model in
// ./board.ts, drawn by ./BoardLayer.tsx). Coordinates live in view placements, never on entities.
// Pan and zoom: ./useBoardViewport.ts.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { getDisplayName } from '../core/tiptap';
import type { Entity, ViewPlacement } from '../core/types';
import { CANCEL_DRAG } from '../ui/cancelDrag';
import type { RecordUndo } from '../ui/undoHistory';
import { graphStore } from '../store';
import { ContextMenu } from '../ui/ContextMenu';
import { openingOf, type MenuOpening } from '../ui/menu';
import { UserNotice } from '../ui/notice';
import { useGraphQuery } from '../ui/useGraphQuery';
import { useLatest } from '../ui/useLatest';
import { BoardLayer, type BoardActions } from './BoardLayer';
import { CARD_H, CARD_W, buildBoard, edgeGeometry, isHiddenPlacement, moveNodes, ringAround, withHidden, type BoardEdge, type BoardLoop, type BoardNode, type Point } from './board';
import { ENTITY_DRAG_TYPE, loadBoardData, placementAt, showOnBoard, withPinned, type ShowRequest } from './boardData';
import { StateChangedError, type PlacementPart } from '../store/interface';
import { FarLayer } from './FarLayer';
import { gridSpacing, isFar, onlyPieces, pieceAt } from './farBoard';
import { dataLoaded, hold, shownPlaces, writeFailed, writeLanded, type Dragged, type Pending } from './pending';
import { boardMenuSubject, lineMenu, nodeMenu, spaceMenu, type LineAction, type NodeAction, type SpaceAction } from './boardMenu';
import { placementStep, type PlacementChange } from './placementSteps';
import { NO_GROUP, groupOnBoard, outlinedIds, toggled, togglesGroup, type Selection } from './selection';
import { ToolSwitch } from './ToolSwitch';
import { useBoardViewport } from './useBoardViewport';
import { useBoardTool, useBoxSelect } from './useBoxSelect';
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
  onDelete: (entity: { id: string; name: string }) => void;
  onError: (error: unknown) => void;
  onUndoable: RecordUndo;
  /** To bring into the middle, once the board is loaded; added if it isn't on it. */
  show: ShowRequest | null;
  /** Raised by each ordinary selection, which ends the group (selection.ts). */
  picks: number;
  /** How many cards the group has, for the Inspector; 0 with none. */
  onGroup: (count: number) => void;
}

interface Drag {
  id: string;
  pointerId: number;
  startX: number;
  startY: number;
  origin: Point;
  moved: boolean;
  /** Pressed with Shift or Ctrl/⌘: a click, not a drag, then adds or takes out. */
  toggles: boolean;
}

/** A right-click menu (docs/architecture/menus.md). */
interface BoardMenu {
  /** What it is for, by its data-board-id; null: the board itself, at `at`. */
  id: string | null;
  at: Point;
  opening: MenuOpening;
  /** A pan or a zoom since would leave it pointing at the wrong place: it closes. */
  viewport: Viewport;
}

const loadDefaultBoard = (viewId: string) => loadBoardData(graphStore, viewId);

export function Whiteboard({ selected, focusId, onSelect, onOpen, onDelete, onError, onUndoable, show, picks, onGroup }: WhiteboardProps) {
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
  const drag = useRef<Drag | null>(null);
  /** The right button has called a drag off: its press opens no menu. */
  const rightSpent = useRef(false);
  const [menu, setMenu] = useState<BoardMenu | null>(null);
  const latest = useLatest({ onError });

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
  const board = useMemo(() => built && moveNodes(built, shown), [built, shown]);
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
    const keep = new Set(shown.keys());
    if (focusedId) keep.add(focusedId);
    return visibleBoard(board, nodesById, { left, top, right, bottom }, keep);
  }, [board, nodesById, left, top, right, bottom, shown, focusedId]);

  // A large board zoomed far out is painted (docs/architecture/canvas.md#zoomed-far-out). Only what is being used is
  // an element over it: the piece under the pointer, the focused one, the dragged one and the one with the menu. So
  // a click, a drag, a key or a menu is what it is on the elements.
  const [canPaint, setCanPaint] = useState(true);
  const cannotPaint = useCallback(() => setCanPaint(false), []);
  const far = canPaint && board !== null && isFar(viewport.k, board);
  const [pointedId, setPointedId] = useState<string | null>(null);
  const menuId = menu?.id ?? null;
  const elements = useMemo(() => {
    if (!drawn || !far) return drawn;
    return onlyPieces(drawn, new Set([...shown.keys(), ...[pointedId, focusedId, menuId].filter((id) => id !== null)]));
  }, [drawn, far, shown, pointedId, focusedId, menuId]);

  /**
   * Every change to the board is one write and one undo step (docs/architecture/undo.md). A step
   * whose result the user may not see (a card gone) shows a toast.
   */
  const place = useCallback(
    (changes: PlacementChange[], text: { label: string; what: string }, { toast = false } = {}) => {
      const written = graphStore.setPlacements(viewId!, changes);
      onUndoable(placementStep(graphStore, viewId!, changes, written, text), written, { toast });
      return written.catch((error: unknown) => {
        // Refused for a card a change found off the board: the only thing these writes check, but for add's.
        if (!(error instanceof StateChangedError) || changes.some((c) => 'expect' in c)) throw error;
        throw new UserNotice(`A card is no longer on the board, so ${text.what} wasn’t saved.`);
      });
    },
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
  /** Ends the drag or the box in progress, with nothing written or selected. False if there was neither. */
  const callOff = useCallback(() => {
    const boxEnded = cancelBox();
    if (!drag.current) return boxEnded;
    drag.current = null;
    setDragged(null);
    return true;
  }, [cancelBox]);

  // What else calls a drag off (docs/architecture/canvas.md#calling-a-drag-off).
  useEffect(() => {
    let escapeSpent = false;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      escapeSpent = callOff() || (escapeSpent && event.repeat);
      if (!escapeSpent) return;
      event.preventDefault();
      event.stopPropagation(); // nor a rename or a menu with the focus
    };
    const onRight = (event: Event) => {
      if (rightSpent.current && event.type === 'contextmenu') {
        event.preventDefault();
        event.stopPropagation();
      }
      rightSpent.current = false; // a new press asks as usual
    };
    const onLost = (event: globalThis.PointerEvent) => {
      if (drag.current?.pointerId === event.pointerId) callOff();
    };
    const onAsked = (event: Event) => {
      if (callOff()) event.preventDefault();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onRight, true);
    window.addEventListener('contextmenu', onRight, true);
    // Follows a cancelled pointer too. Heard on the window: a card taken out of the page mid-drag tells the document.
    window.addEventListener('lostpointercapture', onLost);
    window.addEventListener('blur', callOff);
    window.addEventListener(CANCEL_DRAG, onAsked);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onRight, true);
      window.removeEventListener('contextmenu', onRight, true);
      window.removeEventListener('lostpointercapture', onLost);
      window.removeEventListener('blur', callOff);
      window.removeEventListener(CANCEL_DRAG, onAsked);
    };
  }, [callOff]);

  // Bubbling: an Escape that calls a drag off or closes a menu never gets here.
  useEffect(() => {
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!(event.target as Element).closest?.('input, textarea, [contenteditable="true"]')) endGroup();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [endGroup]);

  /** Adds a card to the group or takes it out (Ctrl/⌘ or Shift+click, Space). */
  const toggle = (id: string) => choose(toggled(members, id, selectedCard));

  const takeHold = (event: PointerEvent, node: BoardNode, element: HTMLElement) => {
    callOff(); // a second finger on another card
    element.setPointerCapture(event.pointerId);
    drag.current = {
      id: node.id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: { x: node.x, y: node.y },
      moved: false,
      toggles: togglesGroup(event),
    };
  };
  const onNodeDown = (event: PointerEvent<HTMLDivElement>, node: BoardNode) => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
    event.stopPropagation();
    takeHold(event, node, event.currentTarget);
  };
  const onNodeMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    // The right button pressed too. (A release that never came is a lost capture: the browser says so first.)
    if (event.buttons & 2) return void (rightSpent.current = callOff());
    const dx = (event.clientX - d.startX) / viewport.k;
    const dy = (event.clientY - d.startY) / viewport.k;
    if (!d.moved && Math.hypot(dx, dy) * viewport.k < 4) return;
    d.moved = true;
    setDragged({ id: d.id, at: { x: d.origin.x + dx, y: d.origin.y + dy } });
  };
  const onNodeUp = (event: PointerEvent<HTMLDivElement>, node: BoardNode) => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragged(null);
    if (!d.moved) return d.toggles ? toggle(node.id) : onSelect(node.id);
    const x = Math.round(d.origin.x + (event.clientX - d.startX) / viewport.k);
    const y = Math.round(d.origin.y + (event.clientY - d.startY) / viewport.k);
    // Dragged back where it was: nothing to write, and no undo step that changes nothing.
    if (node.placed && x === d.origin.x && y === d.origin.y) return;
    const stored = data?.placements.find((p) => p.entityId === node.id);
    // Dragging an automatic hub pins it: from now on it has its own placement.
    const placement: ViewPlacement = { viewId: viewId!, entityId: node.id, x, y, width: stored?.width, height: stored?.height, styleJson: stored?.styleJson ?? '{}' };
    // An N-ary hub is on the board whether it has a placement or not: moving one that has none pins it.
    const write = place([{ entityId: node.id, placement, only: ['at'], adds: node.hideOnRemove }], { label: `Moved “${node.label}”`, what: `the move of “${node.label}”` });
    setPending((current) => hold(current, node.id, 'at', { x, y }, write));
    write.then(
      () => setPending((current) => writeLanded(current, write)),
      (error: unknown) => {
        setPending((current) => writeFailed(current, write)); // back to where the store has it
        latest.current.onError(error);
      },
    );
  };

  /**
   * × / Delete: take a card or hub off the board (the entity itself is kept), with Undo. Undo puts
   * back the placement as the store had it (pinned, or none for an automatic hub), even if a
   * just-finished move hasn't reloaded yet.
   */
  const removeFromBoard = async (node: BoardNode) => {
    if (!viewId) return;
    const loaded = data?.placements.find((p) => p.entityId === node.id);
    try {
      if (node.hideOnRemove) {
        // An N-ary relation would come straight back as an automatic hub: hide it on this board.
        const placement: ViewPlacement = {
          viewId,
          entityId: node.id,
          x: Math.round(node.x),
          y: Math.round(node.y),
          width: loaded?.width,
          height: loaded?.height,
          styleJson: withHidden(loaded?.styleJson, true),
        };
        const text = { label: `Hid “${node.label}” on the board`, what: `hiding “${node.label}”` };
        await place([putting(placement, ['style'])], text, { toast: true });
      } else {
        if (!loaded) return;
        const text = { label: `Removed “${node.label}” from the board`, what: `the removal of “${node.label}” from the board` };
        await place([{ entityId: node.id, placement: null }], text, { toast: true });
      }
    } catch (e) {
      onError(e);
    }
  };

  const onNodeKey = (event: KeyboardEvent<HTMLDivElement>, node: BoardNode) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter') onSelect(node.id);
    else if (event.key === ' ') {
      event.preventDefault();
      if (!event.repeat) toggle(node.id);
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && (node.placed || node.hideOnRemove)) void removeFromBoard(node);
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
    if (!far || !drawn || event.button !== 0 || (event.target as HTMLElement).closest('[data-board-id]')) return;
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

  // ------------------------------------------------------------ right-click menus
  const subject = menu && board && menu.viewport === viewport ? boardMenuSubject(menu.id, board) : null;
  if (menu && !subject) setMenu(null); // closed for good: it must not open again if an undo brings the card back
  const closeMenu = useCallback(() => setMenu(null), []);
  const nearMenu = useCallback(() => viewportRef.current, []);
  const onContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    // A card or the board is being dragged with another button: that goes on, and nothing is asked.
    if (drag.current || box.current?.moved || event.buttons & ~2) return;
    const at = toWorld(event.clientX, event.clientY);
    const id = (event.target as Element).closest<HTMLElement>('[data-board-id]')?.dataset.boardId ?? (far && drawn ? pieceAt(drawn, at) : null);
    setMenu({ id, at, opening: openingOf(event), viewport });
  };
  const onNodeAction = (node: BoardNode, action: NodeAction) => {
    if (action === 'open') onOpen(node.id);
    else if (action === 'inspect') onSelect(node.id);
    else if (action === 'show-hidden') showHidden(node);
    else if (action === 'remove') void removeFromBoard(node);
    else onDelete({ id: node.id, name: node.label });
  };
  const onLineAction = (line: BoardEdge | BoardLoop, action: LineAction) => {
    if (action === 'open') onOpen(line.relationId);
    else if (action === 'inspect') onSelect(line.relationId);
    else if ('from' in line) expand(line, edgeGeometry(nodesById.get(line.from)!, nodesById.get(line.to)!, line.bend).mid);
  };
  const onSpaceAction = (action: SpaceAction) => {
    if (action === 'add') addSelected(menu!.at);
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
    remove: (node) => void removeFromBoard(node),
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
          style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.k})`, ...(far ? { '--zoom': viewport.k } : null) } as CSSProperties}
          onFocus={onFocus}
          onBlur={() => setFocusedId(null)}
        >
          {elements && size && <BoardLayer drawn={elements} outlined={boxing.outlined} members={members} menuId={menuId} far={far} actions={actions} />}
        </div>

        {boxing.rect && <div className="select-box" style={boxing.rect} />}

        {board && board.nodes.length === 0 && (
          <div className="canvas-empty muted">
            <p>Drag notes or relations from the list onto the board.</p>
          </div>
        )}
      </div>

      {menu && subject?.kind === 'node' && (
        <ContextMenu opening={menu.opening} near={nearMenu} onClose={closeMenu} label={`Menu of ${subject.node.label}`} items={nodeMenu(subject.node)} onPick={(action) => onNodeAction(subject.node, action)} />
      )}
      {menu && subject?.kind === 'edge' && (
        <ContextMenu opening={menu.opening} near={nearMenu} onClose={closeMenu} label={`Menu of ${subject.edge.label || 'the link'}`} items={lineMenu(subject.edge.expandable)} onPick={(action) => onLineAction(subject.edge, action)} />
      )}
      {menu && subject?.kind === 'loop' && (
        <ContextMenu opening={menu.opening} near={nearMenu} onClose={closeMenu} label={`Menu of ${subject.loop.label || 'the self-link'}`} items={lineMenu(false)} onPick={(action) => onLineAction(subject.loop, action)} />
      )}
      {menu && subject?.kind === 'space' && <ContextMenu opening={menu.opening} near={nearMenu} onClose={closeMenu} label="Menu of the whiteboard" items={spaceMenu(!!canAddSelected)} onPick={onSpaceAction} />}
    </section>
  );
}
