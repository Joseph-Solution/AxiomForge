// A large board zoomed far out: it is painted on one canvas, with less detail, instead of being an
// element per card, line and label (decision #129, docs/architecture/canvas.md#zoomed-far-out).
// No React: when that is, what is at a point, and the painting. Unit-tested in tests/farBoard.test.ts.

import type { Viewport } from '../ui/viewState';
import { curveControl, loopGeometry, type Board, type BoardNode, type Point } from './board';
import type { DrawnBoard } from './visibleBoard';

/** Below this zoom a card's text is too small to read, and what is in view soon thousands of elements. */
export const FAR_ZOOM = 0.35;
/** Cards, hubs, lines and loops. A board with fewer is as fast with elements, and stays as it is at any zoom. */
export const FAR_PIECES = 500;
/** From here up, names, arrowheads, dashes and the dots of the lines are painted too; below, they are specks. */
export const NAMES_ZOOM = 0.18;

/** By the whole board, not by what is in view: a pan never changes how it is drawn. */
export function isFar(zoom: number, { nodes, edges, loops }: Board): boolean {
  return zoom < FAR_ZOOM && nodes.length + edges.length + loops.length > FAR_PIECES;
}

/** Half the size of the dot on a line: what a press takes hold of, as on the elements. */
const DOT_REACH = 9;

/** Corner radius of a card or hub, shared with paintNode. */
const nodeRadius = (node: BoardNode) => Math.min(node.shape === 'hub' ? node.h / 2 : 8, node.w / 2, node.h / 2);

/** Whether `node`'s rounded shape covers `at` (strictly more than `inset` units inside when `inset > 0`). */
function nodeCovers(node: BoardNode, at: Point, inset = 0): boolean {
  const r = nodeRadius(node);
  const d = Math.hypot(Math.max(Math.abs(at.x - node.x - node.w / 2) - node.w / 2 + r, 0), Math.max(Math.abs(at.y - node.y - node.h / 2) - node.h / 2 + r, 0));
  return inset > 0 ? d < r - inset : d <= r;
}

/**
 * The id (`data-board-id`) of what is on top at a point of the board, in world coordinates: what the page would
 * find there if everything were an element. Cards and hubs lie over the labels, and the later over the earlier.
 */
export function pieceAt({ nodes, loops, labels }: DrawnBoard, { x, y }: Point): string | null {
  const node = nodes.findLast((n) => nodeCovers(n, { x, y }));
  if (node) return node.id;
  const near = (at: Point) => Math.abs(at.x - x) <= DOT_REACH && Math.abs(at.y - y) <= DOT_REACH;
  const loop = loops.findLast((l) => near(loopGeometry(l.node, l.loop.index).label));
  return loop?.loop.id ?? labels.findLast(({ geometry }) => near(geometry.mid))?.edge.id ?? null;
}

const toSegment = (p: Point, a: Point, b: Point): { d: number; on: Point } => {
  const [dx, dy] = [b.x - a.x, b.y - a.y];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  const on = { x: a.x + dx * t, y: a.y + dy * t };
  return { d: Math.hypot(p.x - on.x, p.y - on.y), on };
};

/** The id (`data-board-id`) of the nearest visible line or loop within `reach` (world units) of `at`, or null. */
export function lineAt({ nodes, edges, loops }: DrawnBoard, at: Point, reach: number): string | null {
  let [hit, best] = [null as string | null, reach];
  const near = (...pts: Point[]) => pts.some((p) => p.x >= at.x - best) && pts.some((p) => p.x <= at.x + best) && pts.some((p) => p.y >= at.y - best) && pts.some((p) => p.y <= at.y + best);
  const pick = (id: string, { d, on }: { d: number; on: Point }) => { if (d <= best && !nodes.some((n) => nodeCovers(n, on, 0.5))) [hit, best] = [id, d]; };
  const curve = (id: string, prev: Point, point: (t: number, u: number) => Point) => {
    for (let i = 1, next = prev; i <= 24; i++, prev = next) pick(id, toSegment(at, prev, (next = point(i / 24, 1 - i / 24))));
  };
  for (const { edge, geometry } of edges) {
    const { start, end } = geometry;
    if (edge.bend === 0) { if (near(start, end)) pick(edge.id, toSegment(at, start, end)); continue; }
    const c = curveControl(geometry);
    if (near(start, c, end)) curve(edge.id, start, (t, u) => ({ x: u * u * start.x + 2 * u * t * c.x + t * t * end.x, y: u * u * start.y + 2 * u * t * c.y + t * t * end.y }));
  }
  for (const { loop, node } of loops) {
    const { start, out, back, end } = loopGeometry(node, loop.index).curve;
    if (near(start, out, back, end)) curve(loop.id, start, (t, u) => ({ x: u * u * u * start.x + 3 * u * u * t * out.x + 3 * u * t * t * back.x + t * t * t * end.x, y: u * u * u * start.y + 3 * u * u * t * out.y + 3 * u * t * t * back.y + t * t * t * end.y }));
  }
  return hit;
}

/** Only these of what is drawn, as elements over the painted board. Their lines are painted. */
export function onlyPieces({ nodes, loops, labels }: DrawnBoard, ids: ReadonlySet<string>): DrawnBoard {
  return {
    nodes: nodes.filter((node) => ids.has(node.id)),
    edges: [],
    labels: labels.filter(({ edge }) => ids.has(edge.id)),
    loops: loops.filter(({ loop }) => ids.has(loop.id)),
  };
}

/** The dots behind the board, in screen pixels apart: further apart once they would run together into a grey sheet. */
export function gridSpacing(zoom: number): number {
  let spacing = 24 * zoom;
  while (spacing < 6) spacing *= 4;
  return spacing;
}

/** Characters that take two places: Chinese, Japanese and Korean, full-width forms and emoji. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** A name's start that fits in this many places, with "…" where it was cut. A guess: `fillText` squeezes the rest. */
export function shortName(name: string, places: number): string {
  let used = 0;
  let kept = '';
  for (const character of name) {
    used += WIDE.test(character) ? 2 : 1;
    if (used > places) return `${kept.trimEnd()}…`;
    kept += character;
  }
  return kept;
}

/** The theme's colours, as the elements have them (App.css). */
export interface FarColours {
  surface: string;
  /** A card's border: --text-muted, since --border is hardly seen on a card of a few pixels. */
  line: string;
  text: string;
  relation: string;
  accent: string;
  font: string;
}

/** How many lines or arrowheads are drawn as one path: all of them in one is far slower, and one each is too. */
const IN_ONE_PATH = 64;

/** `bent`: a curve by `control`. Most are straight, and thousands of curves take twice as long. */
type Line = { from: Point; control: Point; to: Point; bent: boolean; directed: boolean };

/** How far an arrowhead, a dot or a thick line reaches from its place, at most, in world units. */
const HEAD = 100;

/**
 * Paints the board as `viewport` shows it on a canvas of this size (in CSS pixels). `isActive`: the selected
 * entity, and the relation focused in the Inspector.
 */
export function paintBoard(
  ctx: CanvasRenderingContext2D,
  drawn: DrawnBoard,
  { x, y, k }: Viewport,
  size: { width: number; height: number },
  pixelRatio: number,
  colours: FarColours,
  isActive: (id: string) => boolean,
): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.setTransform(pixelRatio * k, 0, 0, pixelRatio * k, pixelRatio * x, pixelRatio * y);
  const detailed = k >= NAMES_ZOOM;
  // What is drawn reaches some way past the view, for the elements' sake: a canvas needs only the view.
  const [left, top, right, bottom] = [-x / k, -y / k, (size.width - x) / k, (size.height - y) / k];
  /** Can anything of what lies between these be in view, or within `reach` of it? */
  const inView = (reach: number, ...points: Point[]) =>
    points.some((p) => p.x >= left - reach) && points.some((p) => p.x <= right + reach) && points.some((p) => p.y >= top - reach) && points.some((p) => p.y <= bottom + reach);
  /** A width in world units, but never thinner than this on the screen. */
  const atLeast = (width: number, pixels: number) => Math.max(width, pixels / k);

  const stroke = (lines: Iterable<Line>, colour: string, width: number, dash: number[]) => {
    ctx.strokeStyle = colour;
    ctx.fillStyle = colour;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    const heads: Line[] = [];
    let count = 0;
    ctx.beginPath();
    for (const line of lines) {
      ctx.moveTo(line.from.x, line.from.y);
      if (line.bent) ctx.quadraticCurveTo(line.control.x, line.control.y, line.to.x, line.to.y);
      else ctx.lineTo(line.to.x, line.to.y);
      if (detailed && line.directed && inView(HEAD, line.to)) heads.push(line);
      if (++count % IN_ONE_PATH === 0) {
        ctx.stroke();
        ctx.beginPath();
      }
    }
    ctx.stroke();
    ctx.setLineDash([]);
    for (let i = 0; i < heads.length; i += IN_ONE_PATH) {
      ctx.beginPath();
      for (const { control, to } of heads.slice(i, i + IN_ONE_PATH)) arrowHead(ctx, control, to, 7 * width);
      ctx.fill();
    }
  };

  const links: Line[] = [];
  const spokes: Line[] = [];
  const active: Line[] = [];
  for (const { edge, geometry } of drawn.edges) {
    const line = { from: geometry.start, control: curveControl(geometry), to: geometry.end, bent: edge.bend !== 0, directed: edge.directed };
    if (!inView(HEAD, line.from, line.control, line.to)) continue;
    (isActive(edge.relationId) ? active : edge.kind === 'spoke' ? spokes : links).push(line);
  }
  // Thousands of lines on few pixels: faint, so the cards still show between them.
  ctx.globalAlpha = detailed ? 1 : 0.6;
  stroke(links, colours.line, atLeast(1.5, 0.6), []);
  stroke(spokes, colours.relation, atLeast(1.5, 0.6), detailed ? [5, 4] : []);
  ctx.globalAlpha = 1;
  stroke(active, colours.accent, atLeast(2.5, 1.5), []);

  for (const { loop, node } of drawn.loops) {
    const { start, out, back, end } = loopGeometry(node, loop.index).curve;
    if (!inView(HEAD, start, out, back, end)) continue;
    ctx.strokeStyle = isActive(loop.relationId) ? colours.accent : colours.line;
    ctx.lineWidth = atLeast(1.5, 0.6);
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.bezierCurveTo(out.x, out.y, back.x, back.y, end.x, end.y);
    ctx.stroke();
  }

  if (detailed) {
    const dot = (at: Point, colour: string) => {
      if (!inView(HEAD, at)) return;
      ctx.fillStyle = colour;
      ctx.beginPath();
      ctx.arc(at.x, at.y, 5, 0, 2 * Math.PI);
      ctx.fill();
    };
    for (const { edge, geometry } of drawn.labels) dot(geometry.mid, isActive(edge.relationId) ? colours.accent : edge.kind === 'spoke' ? colours.relation : colours.line);
    for (const { loop, node } of drawn.loops) dot(loopGeometry(node, loop.index).label, isActive(loop.relationId) ? colours.accent : colours.line);
  }

  if (detailed) ctx.font = `600 15px ${colours.font}`;
  for (const node of drawn.nodes) {
    if (!inView(0, node, { x: node.x + node.w, y: node.y + node.h })) continue;
    paintNode(ctx, node, detailed, colours, isActive(node.id) ? atLeast(4, 2) : atLeast(1, 0.75), isActive(node.id));
  }
}

function paintNode(ctx: CanvasRenderingContext2D, node: BoardNode, detailed: boolean, colours: FarColours, border: number, active: boolean): void {
  const { x, y, w, h } = node;
  const hub = node.shape === 'hub';
  const edgeColour = active ? colours.accent : hub ? colours.relation : colours.line;
  if (!detailed) {
    // Plain rectangles, one in the other: a path filled and stroked takes twice as long.
    ctx.fillStyle = edgeColour;
    ctx.fillRect(x - border / 2, y - border / 2, w + border, h + border);
    const inside = () => ctx.fillRect(x + border / 2, y + border / 2, w - border, h - border);
    ctx.fillStyle = colours.surface;
    inside();
    if (!hub) return;
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = colours.relation;
    inside();
    ctx.globalAlpha = 1;
    return;
  }
  ctx.fillStyle = colours.surface; // the lines end at its border, and others may cross under it
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, nodeRadius(node));
  ctx.fill();
  if (hub) {
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = colours.relation;
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  ctx.strokeStyle = edgeColour;
  ctx.lineWidth = border;
  ctx.stroke();
  ctx.fillStyle = hub ? colours.relation : colours.text;
  ctx.textAlign = hub ? 'center' : 'left';
  const room = w - 2 * (hub ? 14 : 12);
  ctx.fillText(shortName(node.label, Math.floor(room / 7.5)), hub ? x + w / 2 : x + 12, hub ? y + h / 2 + 5 : y + 25, room);
}

/** A triangle whose tip is at `to`, on a line that comes from `control`. */
function arrowHead(ctx: CanvasRenderingContext2D, control: Point, to: Point, length: number): void {
  const reach = Math.hypot(to.x - control.x, to.y - control.y) || 1;
  const [dx, dy] = [((to.x - control.x) / reach) * length, ((to.y - control.y) / reach) * length];
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - dx - dy / 2, to.y - dy + dx / 2);
  ctx.lineTo(to.x - dx + dy / 2, to.y - dy - dx / 2);
  ctx.closePath();
}
