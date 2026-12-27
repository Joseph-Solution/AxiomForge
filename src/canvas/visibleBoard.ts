// Which part of a board is drawn: what is in view, and some way around it (decision #97,
// docs/architecture/canvas.md#large-boards). No React: unit-tested in tests/visibleBoard.test.ts.

import type { Viewport } from '../ui/viewState';
import { curveControl, edgeGeometry, type Board, type BoardEdge, type BoardLoop, type BoardNode, type EdgeGeometry } from './board';

/** A rectangle in world coordinates. */
export interface Area {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** What sticks out of a card: its × and its `+N hidden` badge. */
const NODE_MARGIN = 40;
/** How far a label reaches from its middle: they are as wide as a title. */
const LABEL_MARGIN = 400;

/**
 * What a view of this size shows, and at least half a view more on every side. Its sides are
 * multiples of a step that changes only when the zoom doubles, so small pans and zooms keep it the same.
 */
export function drawnArea({ x, y, k }: Viewport, size: { width: number; height: number }): Area {
  const span = (from: number, length: number): [number, number] => {
    const step = 2 ** Math.ceil(Math.log2(Math.max(length, 1) / k / 2));
    return [(Math.floor(-from / k / step) - 1) * step, (Math.ceil((length - from) / k / step) + 1) * step];
  };
  const [left, right] = span(x, size.width);
  const [top, bottom] = span(y, size.height);
  return { left, top, right, bottom };
}

export interface DrawnEdge {
  edge: BoardEdge;
  geometry: EdgeGeometry;
}

export interface DrawnBoard {
  nodes: BoardNode[];
  edges: DrawnEdge[];
  /** The edges whose label is in the area. */
  labels: DrawnEdge[];
  loops: Array<{ loop: BoardLoop; node: BoardNode }>;
}

/**
 * What to draw of `board`. An edge is drawn when it crosses the area, even if neither end is in it.
 * `keep`: ids drawn wherever they are (the node being dragged, which holds the pointer; what has the
 * keyboard focus, which it would lose).
 */
export function visibleBoard(board: Board, nodesById: ReadonlyMap<string, BoardNode>, area: Area, keep: ReadonlySet<string>): DrawnBoard {
  const touches = (left: number, top: number, right: number, bottom: number, margin: number) =>
    right + margin >= area.left && left - margin <= area.right && bottom + margin >= area.top && top - margin <= area.bottom;

  const edges: DrawnEdge[] = [];
  const labels: DrawnEdge[] = [];
  for (const edge of board.edges) {
    const from = nodesById.get(edge.from)!;
    const to = nodesById.get(edge.to)!;
    // Nowhere near: its curve and label stay within twice its bend of its two ends. Working that out costs far
    // less than the geometry, which a drag of many cards would otherwise redo for every edge at every step.
    const reach = 2 * Math.abs(edge.bend) + LABEL_MARGIN;
    if (!keep.has(edge.id) && !touches(Math.min(from.x, to.x), Math.min(from.y, to.y), Math.max(from.x + from.w, to.x + to.w), Math.max(from.y + from.h, to.y + to.h), reach)) continue;
    const geometry = geometryOf(edge, from, to);
    const { start, end, mid } = geometry;
    // The curve stays inside the triangle of its ends and its control point.
    const control = curveControl(geometry);
    const drawn =
      keep.has(edge.id) ||
      touches(Math.min(start.x, end.x, control.x), Math.min(start.y, end.y, control.y), Math.max(start.x, end.x, control.x), Math.max(start.y, end.y, control.y), 0);
    const shown = { edge, geometry };
    if (drawn) edges.push(shown);
    if (keep.has(edge.id) || touches(mid.x, mid.y, mid.x, mid.y, LABEL_MARGIN)) labels.push(shown);
  }
  return {
    nodes: board.nodes.filter((node) => keep.has(node.id) || touches(node.x, node.y, node.x + node.w, node.y + node.h, NODE_MARGIN)),
    edges,
    labels,
    loops: board.loops.flatMap((loop) => {
      const node = nodesById.get(loop.nodeId)!;
      // A loop reaches further out the more there are on its card (loopGeometry).
      const margin = 44 + loop.index * 22 + LABEL_MARGIN;
      return keep.has(loop.id) || touches(node.x, node.y, node.x + node.w, node.y + node.h, margin) ? [{ loop, node }] : [];
    }),
  };
}

const geometries = new WeakMap<BoardEdge, { from: BoardNode; to: BoardNode; geometry: EdgeGeometry }>();

/** An edge's geometry, the same object for as long as neither end moves. */
function geometryOf(edge: BoardEdge, from: BoardNode, to: BoardNode): EdgeGeometry {
  const known = geometries.get(edge);
  if (known && known.from === from && known.to === to) return known.geometry;
  const geometry = edgeGeometry(from, to, edge.bend);
  geometries.set(edge, { from, to, geometry });
  return geometry;
}
