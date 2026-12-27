// The press on the empty board with "Select" on: it draws a box, and what that touches is the selection. Here
// too: what the switch is on, and Ctrl+A (docs/architecture/canvas.md#selecting-several).

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { useLatest } from '../ui/useLatest';
import type { Viewport } from '../ui/viewState';
import type { BoardNode, Point } from './board';
import { NO_GROUP, boxed, outlinedIds, selectsAll, togglesGroup, touched, type Group, type Selection } from './selection';
import { ON_A_PIECE, type useBoardViewport } from './useBoardViewport';

export type BoardTool = 'move' | 'select';

/** Kept while the app is open, and saved nowhere. */
let sessionTool: BoardTool = 'move';

export function useBoardTool() {
  const [tool, setTool] = useState(sessionTool);
  return [tool, (next: BoardTool) => setTool((sessionTool = next))] as const;
}

interface Box {
  pointerId: number;
  /** The first corner, on the board: a scroll or a zoom leaves it where it is there. */
  from: Point;
  /** The press, on the page. */
  start: Point;
  /** The pointer, from the board element's top left. */
  at: Point;
  adds: boolean;
  moved: boolean;
}

const movedTo = (box: Box, event: PointerEvent): Box => {
  const rect = event.currentTarget.getBoundingClientRect();
  const moved = box.moved || Math.hypot(event.clientX - box.start.x, event.clientY - box.start.y) >= 4;
  return { ...box, at: { x: event.clientX - rect.left, y: event.clientY - rect.top }, moved };
};
/** The corner at the pointer, on the board as it is seen now. */
const cornerOf = ({ at }: Box, { x, y, k }: Viewport): Point => ({ x: (at.x - x) / k, y: (at.y - y) / k });
const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((id) => b.has(id));

interface BoxSelectProps extends Pick<ReturnType<typeof useBoardViewport>, 'viewport' | 'size' | 'toWorld' | 'panHandlers' | 'panning'> {
  tool: BoardTool;
  /** Undefined until the board is loaded. */
  nodes: readonly BoardNode[] | undefined;
  members: Group;
  /** The selected card, if the board has it. */
  selected: string | null;
  choose: (selection: Selection) => void;
  /** A click on the empty board. */
  onClick: () => void;
  /** Set when the right button has called the box off: its press opens no menu. */
  rightSpentRef: RefObject<boolean>;
  /** What is outlined with no box, and what that is made of. */
  outlined: ReadonlySet<string>;
  selectedId: string | undefined;
  focusId: string | null;
}

export function useBoxSelect({ tool, nodes, members, selected, choose, onClick, rightSpentRef, outlined, selectedId, focusId, viewport, size, toWorld, panHandlers, panning }: BoxSelectProps) {
  const box = useRef<Box | null>(null);
  const [shown, setShown] = useState<Box | null>(null);
  const keep = useCallback((next: Box | null) => {
    box.current = next;
    setShown(next);
  }, []);
  /** Ends the box with nothing selected. False if there was none. */
  const cancel = useCallback(() => {
    if (!box.current) return false;
    keep(null);
    return true;
  }, [keep]);

  // A resize moves the board under the pointer: the box is called off, as by a lost pointer.
  useLayoutEffect(() => void cancel(), [size, cancel]);

  const latest = useLatest({ nodes, choose });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !selectsAll(event)) return;
      // Only with the focus on the board or on nothing: elsewhere the key is what it was.
      const target = event.target as Element;
      if (target !== document.body && !target.closest?.('.canvas-viewport, .canvas-toolbar')) return;
      event.preventDefault(); // nor the text of the page
      const { nodes, choose } = latest.current;
      if (!nodes || box.current) return;
      const everywhere = touched(nodes, { x: -Infinity, y: -Infinity }, { x: Infinity, y: Infinity });
      choose(boxed(NO_GROUP, everywhere, false, null)!);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [latest]);

  const handlers = {
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      if (box.current) return; // one pointer at a time
      if (tool !== 'select' || event.button !== 0 || (event.target as Element).closest(ON_A_PIECE)) return panHandlers.onPointerDown(event);
      if (panning() || !nodes) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      const start = { x: event.clientX, y: event.clientY };
      const pressed = { pointerId: event.pointerId, from: toWorld(start.x, start.y), start, at: start, adds: togglesGroup(event), moved: false };
      keep(movedTo(pressed, event));
    },
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
      panHandlers.onPointerMove(event);
      if (box.current?.pointerId !== event.pointerId) return;
      if (event.buttons & 2) return void (rightSpentRef.current = cancel());
      keep(movedTo(box.current, event));
    },
    onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
      panHandlers.onPointerUp(event);
      if (box.current?.pointerId !== event.pointerId) return;
      const end = movedTo(box.current, event);
      keep(null);
      if (event.button !== 0) return; // another button added, and let go last
      if (!end.moved) return onClick();
      const selection = nodes && boxed(members, touched(nodes, end.from, cornerOf(end, viewport)), end.adds, selected);
      if (selection) choose(selection);
    },
    onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => {
      panHandlers.onLostPointerCapture(event);
      if (event.target === event.currentTarget && box.current?.pointerId === event.pointerId) cancel();
    },
  };

  const drawing = shown?.moved ? shown : null;
  let rect = null;
  let next = outlined;
  if (drawing) {
    const { from, at, adds } = drawing;
    const corner = { x: viewport.x + from.x * viewport.k, y: viewport.y + from.y * viewport.k };
    rect = { left: Math.min(corner.x, at.x), top: Math.min(corner.y, at.y), width: Math.abs(corner.x - at.x), height: Math.abs(corner.y - at.y) };
    const selection = nodes && boxed(members, touched(nodes, from, cornerOf(drawing, viewport)), adds, selected);
    if (selection) next = selection.select ? new Set([selection.select]) : outlinedIds(selection.ids, selectedId, focusId);
  }
  // The same set for as long as the same cards are in it: a painted board is painted again for a new one.
  const [held, setHeld] = useState(outlined);
  const preview = drawing ? (sameIds(held, next) ? held : next) : outlined;
  if (drawing && preview !== held) setHeld(preview);

  return { box, cancel, handlers, rect, outlined: preview };
}
