// The line and the marked card of a link being dragged. A layer with its own state: a move of the pointer draws
// nothing else again (docs/architecture/canvas.md#the-link-handle).

import { useLayoutEffect, useState, type RefObject } from 'react';
import type { Viewport } from '../ui/viewState';
import type { BoardNode, Point } from './board';
import { linkStart, linkTarget } from './linkDrag';

export interface LinkLine {
  sourceId: string;
  /** The pointer, in screen pixels from the board's top left corner. */
  at: Point;
  /** Over the board itself, not a control over it: only then is a card marked. */
  onBoard: boolean;
}

export type DrawLine = (line: LinkLine | null) => void;

export function LinkLayer({ drawRef, nodesById, viewport: { x, y, k } }: { drawRef: RefObject<DrawLine | null>; nodesById: ReadonlyMap<string, BoardNode>; viewport: Viewport }) {
  const [line, setLine] = useState<LinkLine | null>(null);
  useLayoutEffect(() => {
    drawRef.current = setLine;
  }, [drawRef]);
  const source = line && nodesById.get(line.sourceId);
  if (!line || !source) return null;
  const from = linkStart(source);
  const target = line.onBoard ? linkTarget(nodesById.values(), source.id, { x: (line.at.x - x) / k, y: (line.at.y - y) / k }) : null;
  return (
    <svg className="link-layer" aria-hidden="true">
      {target && <rect className="link-mark" data-target={target.id} x={target.x * k + x} y={target.y * k + y} width={target.w * k} height={target.h * k} rx={8 * k} />}
      <line x1={from.x * k + x} y1={from.y * k + y} x2={line.at.x} y2={line.at.y} markerEnd="url(#af-arrow)" />
    </svg>
  );
}
