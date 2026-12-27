// The drag of a card on the whiteboard, from the press to the release, and what calls it off
// (docs/architecture/canvas.md#calling-a-drag-off).

import { useCallback, useEffect, useRef, type Dispatch, type PointerEvent, type RefObject, type SetStateAction } from 'react';
import type { ViewPlacement } from '../core/types';
import { CANCEL_DRAG } from '../ui/cancelDrag';
import { useLatest } from '../ui/useLatest';
import type { BoardNode, Point } from './board';
import { hold, writeFailed, writeLanded, type Dragged, type Pending } from './pending';
import type { PlacementChange } from './placementSteps';
import { togglesGroup } from './selection';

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

interface CardDragProps {
  viewId: string | null;
  zoom: number;
  placements: readonly ViewPlacement[] | undefined;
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
}

export function useCardDrag({ viewId, zoom, placements, place, setDragged, setPending, cancelBox, rightSpentRef, onClick, onError }: CardDragProps) {
  const drag = useRef<Drag | null>(null);
  const latest = useLatest({ onError });

  /** Ends the drag or the box in progress, with nothing written or selected. False if there was neither. */
  const callOff = useCallback(() => {
    const boxEnded = cancelBox();
    if (!drag.current) return boxEnded;
    drag.current = null;
    setDragged(null);
    return true;
  }, [cancelBox, setDragged]);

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
  }, [callOff, rightSpentRef]);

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
    if (event.buttons & 2) return void (rightSpentRef.current = callOff());
    const dx = (event.clientX - d.startX) / zoom;
    const dy = (event.clientY - d.startY) / zoom;
    if (!d.moved && Math.hypot(dx, dy) * zoom < 4) return;
    d.moved = true;
    setDragged({ id: d.id, at: { x: d.origin.x + dx, y: d.origin.y + dy } });
  };
  const onNodeUp = (event: PointerEvent<HTMLDivElement>, node: BoardNode) => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragged(null);
    if (!d.moved) return onClick(node.id, d.toggles);
    const x = Math.round(d.origin.x + (event.clientX - d.startX) / zoom);
    const y = Math.round(d.origin.y + (event.clientY - d.startY) / zoom);
    // Dragged back where it was: nothing to write, and no undo step that changes nothing.
    if (node.placed && x === d.origin.x && y === d.origin.y) return;
    const stored = placements?.find((p) => p.entityId === node.id);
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

  return { drag, takeHold, onNodeDown, onNodeMove, onNodeUp };
}
