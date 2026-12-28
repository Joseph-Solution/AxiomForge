// The drag of a card on the whiteboard or of one of its handles, from the press to the release, and what calls it off
// (docs/architecture/canvas.md#calling-a-drag-off).

import { useCallback, useEffect, useLayoutEffect, useRef, type Dispatch, type PointerEvent, type RefObject, type SetStateAction } from 'react';
import type { ViewPlacement } from '../core/types';
import type { DrawLink } from '../app/useEntityActions';
import { CANCEL_DRAG } from '../ui/cancelDrag';
import { useLatest } from '../ui/useLatest';
import { resized, type BoardNode, type Point, type Size, type StoredSize } from './board';
import { dropped, moveChanges, shifted, sizeChange, type Places } from './groupChanges';
import { isDrag } from './linkDrag';
import type { DrawLine } from './LinkLayer';
import { hold, holdAll, writeFailed, writeLanded, type Dragged, type Pending } from './pending';
import type { PlacementChange } from './placementSteps';
import { togglesGroup, type Group } from './selection';

interface Drag {
  id: string;
  pointerId: number;
  /** The press: on the screen, and the point of the board under it then. */
  startX: number;
  startY: number;
  from: Point;
  /** Where each card being dragged was at the press: the group, or the one card. */
  origins: Places;
  /** How far the last move of the pointer took it, on the board; none while the press is still a press. */
  by?: Point;
  /** Pressed with Shift or Ctrl/⌘: a click, not a drag, then adds or takes out. */
  toggles: boolean;
  /** A press on the handle: the card's size then. The drag changes that, and not where it is. */
  size?: Size;
  /** A press on the link handle: the drag draws a link from the card, and moves nothing. */
  linkHandle?: Element;
  /** Where the pointer of a link drag was last, in the window; none while it is still a press. */
  at?: Point;
}

const NO_PLACES: Places = new Map();

interface CardDragProps {
  viewId: string | null;
  toWorld: (clientX: number, clientY: number) => Point;
  placements: readonly ViewPlacement[] | undefined;
  /** The cards and hubs the board has now. */
  nodesById: ReadonlyMap<string, BoardNode>;
  members: Group;
  place: (changes: PlacementChange[], text: { label: string; what: string }) => Promise<unknown>;
  setDragged: (dragged: Dragged | null) => void;
  setPending: Dispatch<SetStateAction<Pending>>;
  /** Ends the box being drawn; false if there was none. */
  cancelBox: () => boolean;
  /** Set when the right button has called a drag off: its press opens no menu. */
  rightSpentRef: RefObject<boolean>;
  /** A press released without a drag. */
  onClick: (id: string, toggles: boolean) => void;
  onError: (error: unknown) => void;
  /** The board's element: it holds the pointer of a link drag, whose card may leave the page. */
  boardRef: RefObject<HTMLDivElement | null>;
  /** Draws the line of a link drag (LinkLayer.tsx). */
  drawLineRef: RefObject<DrawLine | null>;
  /** A box or a pan is under way: what began first goes on, and no link drag begins. */
  busy: () => boolean;
  onLink: (link: DrawLink) => void;
  /** A press on the link handle released without a drag. */
  onLinkPress: (id: string, handle: Element) => void;
  /** The id of what the page shows at a point, `element` being what is there (Whiteboard.tsx). */
  pieceOn: (element: Element | null, at: Point) => string | null;
}

export function useCardDrag({ viewId, toWorld, placements, nodesById, members, place, setDragged, setPending, cancelBox, rightSpentRef, onClick, onError, boardRef, drawLineRef, busy, onLink, onLinkPress, pieceOn }: CardDragProps) {
  const drag = useRef<Drag | null>(null);

  /** Ends the drag or the box in progress, with nothing written or selected. False if there was neither. */
  const callOff = useCallback(() => {
    const boxEnded = cancelBox();
    if (!drag.current) return boxEnded;
    drag.current = null;
    setDragged(null);
    drawLineRef.current?.(null);
    return true;
  }, [cancelBox, setDragged, drawLineRef]);

  /** The card or hub that letting go at a point of the window would link `from` to: the one the user sees there. */
  const targetAt = (from: string, { x, y }: Point) => {
    const id = pieceOn(document.elementFromPoint(x, y), toWorld(x, y));
    const node = id ? nodesById.get(id) : undefined;
    return node && node.id !== from ? node : null;
  };
  /** Draws the line to the pointer's last place, and marks what is there now. */
  const aim = () => {
    const d = drag.current;
    if (!d?.at) return;
    const rect = boardRef.current!.getBoundingClientRect();
    drawLineRef.current?.({ sourceId: d.id, at: { x: d.at.x - rect.left, y: d.at.y - rect.top }, targetId: targetAt(d.id, d.at)?.id });
  };
  // What is under a resting pointer changes with a scroll, a zoom or a reload, and each draws the board again.
  useLayoutEffect(() => aim());
  const linkMove = (event: globalThis.PointerEvent) => {
    const d = drag.current;
    if (!d?.linkHandle || d.pointerId !== event.pointerId) return;
    if (event.buttons & 2) return void (rightSpentRef.current = callOff());
    if (!(event.buttons & 1)) return void callOff(); // the main button let go while another is held
    if (!d.at && !isDrag(event.clientX - d.startX, event.clientY - d.startY)) return;
    d.at = { x: event.clientX, y: event.clientY };
    aim();
  };
  const linkUp = (event: globalThis.PointerEvent) => {
    const d = drag.current;
    if (!d?.linkHandle || d.pointerId !== event.pointerId) return;
    drag.current = null;
    drawLineRef.current?.(null);
    // Far from the press is a drag, also with no move in between.
    if (!d.at && !isDrag(event.clientX - d.startX, event.clientY - d.startY)) return void (d.linkHandle.isConnected && onLinkPress(d.id, d.linkHandle));
    const source = nodesById.get(d.id);
    const target = targetAt(d.id, { x: event.clientX, y: event.clientY });
    if (source && target) onLink({ viewId: viewId!, sourceId: source.id, targetId: target.id, sourceName: source.label, targetName: target.label, toHub: target.shape === 'hub' });
  };
  const latest = useLatest({ onError, linkMove, linkUp });

  // The card a link drag began on has gone from the board. A reload that keeps it doesn't end the drag.
  useEffect(() => {
    if (drag.current?.linkHandle && !nodesById.has(drag.current.id)) callOff();
  }, [nodesById, callOff]);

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
      const d = drag.current;
      // A link drag is also called off by a right press without a move, and by a second finger wherever it lands.
      if (d?.linkHandle && event.type === 'pointerdown') {
        const { button, pointerId, target } = event as globalThis.PointerEvent;
        if (button === 2 || pointerId !== d.pointerId) {
          // Nor a pan, a box or another drag. Beside the board the press does what it always does.
          if (button === 2 || boardRef.current?.contains(target as Node)) event.stopPropagation();
          callOff();
          rightSpentRef.current = button === 2;
          return;
        }
      }
      if (rightSpentRef.current && event.type === 'contextmenu') {
        event.preventDefault();
        event.stopPropagation();
      }
      rightSpentRef.current = false; // a new press asks as usual
    };
    const onLost = (event: globalThis.PointerEvent) => {
      if (drag.current?.pointerId === event.pointerId) callOff();
    };
    const onAsked = (event: Event) => {
      if (callOff()) event.preventDefault();
    };
    const onMove = (event: globalThis.PointerEvent) => latest.current.linkMove(event);
    const onUp = (event: globalThis.PointerEvent) => latest.current.linkUp(event);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onRight, true);
    window.addEventListener('contextmenu', onRight, true);
    // Follows a cancelled pointer too. Heard on the window: a card taken out of the page mid-drag tells the document.
    window.addEventListener('lostpointercapture', onLost);
    window.addEventListener('blur', callOff);
    window.addEventListener(CANCEL_DRAG, onAsked);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onRight, true);
      window.removeEventListener('contextmenu', onRight, true);
      window.removeEventListener('lostpointercapture', onLost);
      window.removeEventListener('blur', callOff);
      window.removeEventListener(CANCEL_DRAG, onAsked);
    };
  }, [callOff, rightSpentRef, boardRef, latest]);

  /** The card shows what a write sets until the loaded data has it, or the write fails. */
  const follow = (write: Promise<unknown>) =>
    void write.then(
      () => setPending((current) => writeLanded(current, write)),
      (error: unknown) => {
        setPending((current) => writeFailed(current, write)); // back to where the store has it
        latest.current.onError(error);
      },
    );

  /** One write and one undo step for one card's size; an empty `size` is the default. */
  const resize = (node: BoardNode, size: StoredSize) => {
    const name = `“${node.label}”`;
    const write = place([sizeChange(viewId!, node, size, placements ?? [])], { label: `Resized ${name}`, what: `the resize of ${name}` });
    setPending((current) => hold(current, node.id, 'size', size, write));
    follow(write);
  };

  const takeHold = (event: PointerEvent, node: BoardNode, element: HTMLElement, size?: Size) => {
    callOff(); // a second finger on another card
    element.setPointerCapture(event.pointerId);
    drag.current = {
      id: node.id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      from: toWorld(event.clientX, event.clientY),
      origins: new Map((members.has(node.id) ? [...members] : [node.id]).map((id) => [id, nodesById.get(id)!])),
      toggles: togglesGroup(event),
      size,
    };
  };
  const onNodeDown = (event: PointerEvent<HTMLDivElement>, node: BoardNode) => {
    if (event.button !== 0) return;
    const link = (event.target as HTMLElement).closest('.node-link');
    if (!link && (event.target as HTMLElement).closest('button')) return;
    event.stopPropagation();
    if (link) {
      event.preventDefault(); // no mouse events after a finger's tap: one of them would close the chooser at once
      if (drag.current || busy()) return;
      event.currentTarget.focus({ preventScroll: true }); // as a press on a card does
      takeHold(event, node, boardRef.current!);
      drag.current!.linkHandle = link;
      return;
    }
    // The handle takes the pointer itself, so that a double-click after a press on it is seen to be on it.
    const handle = (event.target as HTMLElement).closest<HTMLElement>('.node-resize');
    takeHold(event, node, handle ?? event.currentTarget, handle ? { w: node.w, h: node.h } : undefined);
  };
  const onNodeMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.linkHandle || d.pointerId !== event.pointerId) return;
    // The right button pressed too. (A release that never came is a lost capture: the browser says so first.)
    if (event.buttons & 2) return void (rightSpentRef.current = callOff());
    if (!d.by && !isDrag(event.clientX - d.startX, event.clientY - d.startY)) return;
    // Points of the board, so a zoom or a pan in mid-drag is right by itself.
    const at = toWorld(event.clientX, event.clientY);
    const by = (d.by = { x: at.x - d.from.x, y: at.y - d.from.y });
    setDragged(d.size ? { id: d.id, places: NO_PLACES, size: resized(d.size, by) } : { id: d.id, places: shifted(d.origins, by) });
  };
  const onNodeUp = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.linkHandle || d.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragged(null);
    const { by } = d; // what is shown is what is written
    if (!by) {
      if (d.size) return; // a press on the handle selects nothing
      event.currentTarget.focus({ preventScroll: true }); // a mouse has it there already; a finger or a pen not
      return onClick(d.id, d.toggles);
    }
    if (d.size) {
      const node = nodesById.get(d.id);
      const to = resized(d.size, by);
      // Gone from the board since the press, or the size it was: nothing to write.
      if (node && (to.w !== d.size.w || to.h !== d.size.h)) resize(node, { width: to.w, height: to.h });
      return;
    }
    // Dragged back where it was: nothing to write, and no undo step that changes nothing.
    if (!Math.round(by.x) && !Math.round(by.y)) return;
    const nodes = [...d.origins.keys()].flatMap((id) => nodesById.get(id) ?? []);
    // One has left the board since the press: the whole move or none of it.
    if (nodes.length !== d.origins.size) return;
    const to = dropped(d.origins, d.id, by);
    const name = nodes.length > 1 ? `${nodes.length} cards` : `“${nodes[0].label}”`;
    const write = place(moveChanges(viewId!, nodes, to, placements ?? []), { label: `Moved ${name}`, what: `the move of ${name}` });
    setPending((current) => holdAll(current, 'at', to, write));
    follow(write);
  };

  return { drag, takeHold, onNodeDown, onNodeMove, onNodeUp, resize };
}
