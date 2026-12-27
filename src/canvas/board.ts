// Pure whiteboard model: turns placements + relations into cards, hubs, edges, and self-loops
// following docs/architecture/canvas.md. No React, no store: unit-tested directly.

import { isHiddenPlacement } from '../core/bareLink';
import { getDisplayName } from '../core/tiptap';
import { ROLE_SOURCE, ROLE_TARGET, type ViewPlacement } from '../core/types';
import { relationName } from '../inspector/connections';
import type { BoardEntity, EntityRelationsResult, RoleWithTarget } from '../store/interface';

type BoardRole = RoleWithTarget<BoardEntity>;

export const CARD_W = 200;
export const CARD_H = 76;
export const CARD_MIN_W = 120;
/** The title alone. */
export const CARD_MIN_H = 44;
export const CARD_MAX_W = 600;
export const CARD_MAX_H = 480;
export const HUB_W = 160;
export const HUB_H = 44;
/** Distance between parallel edges joining the same two nodes. */
export const PARALLEL_GAP = 36;

export interface BoardNode {
  id: string; // entity id
  entity: BoardEntity;
  shape: 'card' | 'hub';
  /** Top-left corner and size, in world coordinates. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** A card with a size of its own, which "Default size" takes away. */
  sized?: boolean;
  /** false = an automatic hub (N-ary relation not placed itself): positioned at its members. */
  placed: boolean;
  /** Automatic hubs: the members it is centered between (those on the board before it was). */
  around?: readonly string[];
  label: string;
  /** Hubs: active members that are not on the board (distinct ids, in slot order). */
  hidden: string[];
  /**
   * Removing its placement would bring it straight back as an automatic hub (an N-ary relation
   * with 2+ members on the board), so "remove from board" hides it on this board instead.
   */
  hideOnRemove: boolean;
}

export interface BoardEdge {
  id: string;
  relationId: string;
  /** 'link' = a 2-slot relation drawn as one edge; 'spoke' = hub → member. */
  kind: 'link' | 'spoke';
  from: string;
  to: string;
  /** Link: the relation's title, or both role names for a custom pair; spoke: the role name. */
  label: string;
  /** Arrowhead at `to` (source → target links). */
  directed: boolean;
  /** An upgraded ('explicit') 2-node link, which the user may expand into a hub card. */
  expandable: boolean;
  /** Perpendicular offset of the curve's midpoint (0 = straight), for parallel edges. */
  bend: number;
}

export interface BoardLoop {
  id: string;
  relationId: string;
  nodeId: string;
  label: string;
  /** Stacking index among the loops on the same node. */
  index: number;
  /** A link from a card to itself that was made explicitly, so its menu can delete it. */
  deletable?: true;
}

export interface Board {
  nodes: BoardNode[];
  edges: BoardEdge[];
  loops: BoardLoop[];
}

export interface BoardInput {
  placements: readonly ViewPlacement[];
  /** Every placed entity (missing or soft-deleted ones are skipped, their placement kept). */
  entities: ReadonlyMap<string, BoardEntity>;
  /** Active relations touching a placed entity, plus placed relations (duplicates are fine). */
  relations: readonly EntityRelationsResult<BoardEntity>[];
}

const isActive = (entity: BoardEntity | undefined): entity is BoardEntity => !!entity && entity.deletedAt == null;

function parseStyle(styleJson: string | undefined): Record<string, unknown> {
  try {
    const style: unknown = JSON.parse(styleJson || '{}');
    return style && typeof style === 'object' && !Array.isArray(style) ? (style as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export { isHiddenPlacement };

/** The style JSON with the hidden flag set or cleared (other style keys are kept). */
export function withHidden(styleJson: string | undefined, hidden: boolean): string {
  const style = parseStyle(styleJson);
  if (hidden) style.hidden = true;
  else delete style.hidden;
  return JSON.stringify(style);
}
const activeSlots = (roles: BoardRole[]) => roles.filter((role) => role.active);

/** Distinct member ids in slot order. */
function distinctTargets(roles: BoardRole[]): string[] {
  return [...new Set(roles.map((role) => role.targetId))];
}

export function nodeCenter(node: Pick<BoardNode, 'x' | 'y' | 'w' | 'h'>): { x: number; y: number } {
  return { x: node.x + node.w / 2, y: node.y + node.h / 2 };
}

/** Label of a 2-slot relation's edge. Bare source/target links have none. */
function linkLabel(relation: BoardEntity, roles: BoardRole[]): string {
  const title = relation.title?.trim();
  if (title) return title;
  const names = roles.map((role) => role.roleName);
  const plain = names.includes(ROLE_SOURCE) && names.includes(ROLE_TARGET);
  return plain ? '' : names.join(' · ');
}

export interface Size {
  w: number;
  h: number;
}

/** A size as a placement holds it; none of it for the default. */
export type StoredSize = Pick<Partial<ViewPlacement>, 'width' | 'height'>;

const within = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && !Number.isNaN(value) ? Math.min(max, Math.max(min, value)) : fallback;

/**
 * How large a card or hub is, for everything that draws or measures it. A card's stored size outside the range
 * is drawn within it, and left as it is in the store. Hubs can't be resized.
 */
export function nodeSize(hub: boolean, stored?: StoredSize): Size {
  if (hub) return { w: stored?.width ?? HUB_W, h: stored?.height ?? HUB_H };
  return { w: within(stored?.width, CARD_MIN_W, CARD_MAX_W, CARD_W), h: within(stored?.height, CARD_MIN_H, CARD_MAX_H, CARD_H) };
}

const isSized = (stored: StoredSize) => stored.width != null || stored.height != null;

/** The size a drag of a card's handle gives: what it was at the press and as far as the pointer went, in whole numbers. */
export function resized(from: Size, by: Point): Size {
  return nodeSize(false, { width: Math.round(from.w + by.x), height: Math.round(from.h + by.y) });
}

/** The whole lines of text a card this high has room for, under its title; `font` is the root's, in px (App.css: .board-node, .card-title, .card-snippet). */
export function snippetLines(h: number, font = 16): number {
  const rest = h - 2 - 16 - 1.25 * font - 2; // border, padding, title, gap
  return Math.max(0, Math.floor(rest / (1.0625 * font)));
}

export function buildBoard({ placements, entities, relations }: BoardInput): Board {
  const nodes = new Map<string, BoardNode>();
  const byRelation = new Map<string, EntityRelationsResult<BoardEntity>>();
  for (const result of relations) {
    if (isActive(result.relation)) byRelation.set(result.relation.id, result);
  }

  // 1. Placed cards and hubs. Hidden entities (and, for relations, their edges) are left out.
  const hiddenIds = new Set<string>();
  for (const placement of placements) {
    if (isHiddenPlacement(placement)) {
      hiddenIds.add(placement.entityId);
      continue;
    }
    const entity = entities.get(placement.entityId);
    if (!isActive(entity)) continue;
    const hub = entity.kind === 'relation';
    const roles = byRelation.get(entity.id)?.roles ?? [];
    nodes.set(entity.id, {
      id: entity.id,
      entity,
      shape: hub ? 'hub' : 'card',
      x: placement.x,
      y: placement.y,
      ...nodeSize(hub, placement),
      ...(!hub && isSized(placement) && { sized: true }),
      placed: true,
      label: hub ? relationName(entity, roles) : getDisplayName(entity),
      hidden: [],
      hideOnRemove: hub && roles.length >= 3,
    });
  }
  const placedIds = new Set(nodes.keys());

  // 2. Decide each relation's shape by its slot count (a deleted member keeps its slot):
  //    placed or 3+ slots → hub; 2 slots → edge or loop; 1 slot → only when placed.
  const edges: BoardEdge[] = [];
  const loops: BoardLoop[] = [];
  const hubs: Array<{ relation: BoardEntity; roles: BoardRole[] }> = [];
  const links: Array<{ relation: BoardEntity; roles: BoardRole[] }> = [];
  const waiting: Array<{ relation: BoardEntity; roles: BoardRole[]; allRoles: BoardRole[] }> = [];
  for (const { relation, roles: allRoles } of byRelation.values()) {
    if (hiddenIds.has(relation.id)) continue;
    const roles = activeSlots(allRoles);
    if (placedIds.has(relation.id)) hubs.push({ relation, roles });
    else if (allRoles.length >= 3) waiting.push({ relation, roles, allRoles });
    else if (allRoles.length === 2) links.push({ relation, roles });
  }

  // Automatic hubs appear once 2+ members are on the board. A member may itself be an automatic
  // hub (a relation about a relation), so repeat until nothing new appears.
  for (let added = true; added; ) {
    added = false;
    for (let i = 0; i < waiting.length; i++) {
      const { relation, roles, allRoles } = waiting[i];
      const members = distinctTargets(roles).filter((id) => nodes.has(id) && id !== relation.id);
      if (members.length < 2) continue;
      nodes.set(relation.id, {
        id: relation.id,
        entity: relation,
        shape: 'hub',
        ...automaticHubAt(members.map((id) => nodes.get(id)!)),
        w: HUB_W,
        h: HUB_H,
        placed: false,
        around: members,
        label: relationName(relation, allRoles),
        hidden: [],
        hideOnRemove: true,
      });
      hubs.push({ relation, roles });
      waiting.splice(i--, 1);
      added = true;
    }
  }

  // 3. Edges, now that every node (placed or automatic) exists.
  const loopCount = new Map<string, number>();
  const nextLoop = (nodeId: string) => {
    const index = loopCount.get(nodeId) ?? 0;
    loopCount.set(nodeId, index + 1);
    return index;
  };
  for (const { relation, roles } of hubs) {
    const hub = nodes.get(relation.id)!;
    hub.hidden = distinctTargets(roles).filter((id) => !nodes.has(id) && id !== relation.id);
    for (const role of roles) {
      if (role.targetId === relation.id) {
        // A slot pointing at the relation itself: a role-labelled loop on its own hub.
        loops.push({ id: role.id, relationId: relation.id, nodeId: relation.id, label: role.roleName, index: nextLoop(relation.id) });
        continue;
      }
      if (!nodes.has(role.targetId)) continue;
      edges.push({
        id: role.id,
        relationId: relation.id,
        kind: 'spoke',
        from: relation.id,
        to: role.targetId,
        label: role.roleName,
        directed: false,
        expandable: false,
        bend: 0,
      });
    }
  }
  for (const { relation, roles } of links) {
    if (roles.length < 2) continue; // a member is deleted
    const ordered = orderPair(roles);
    const [from, to] = ordered.map((role) => role.targetId);
    if (!nodes.has(from) || !nodes.has(to)) continue;
    const label = linkLabel(relation, roles);
    if (from === to) {
      loops.push({ id: relation.id, relationId: relation.id, nodeId: from, label, index: nextLoop(from), ...(relation.linkOrigin !== 'inline' && { deletable: true }) });
      continue;
    }
    edges.push({
      id: relation.id,
      relationId: relation.id,
      kind: 'link',
      from,
      to,
      label,
      directed: ordered[0].roleName === ROLE_SOURCE && ordered[1].roleName === ROLE_TARGET,
      expandable: relation.linkOrigin !== 'inline',
      bend: 0,
    });
  }

  spreadParallelEdges(edges);
  return { nodes: [...nodes.values()], edges, loops };
}

/** Where an automatic hub goes: between its members. */
function automaticHubAt(members: readonly BoardNode[]): Point {
  const centers = members.map(nodeCenter);
  const cx = centers.reduce((sum, c) => sum + c.x, 0) / centers.length;
  const cy = centers.reduce((sum, c) => sum + c.y, 0) / centers.length;
  // Between two members, the midpoint is on their edge: nudge the hub off it.
  const offset = members.length === 2 ? CARD_H : 0;
  return { x: cx - HUB_W / 2, y: cy - HUB_H / 2 + offset };
}

const NO_SIZES: ReadonlyMap<string, StoredSize> = new Map();

/**
 * The board with some placed nodes elsewhere or cards of another size, as buildBoard would draw it, without
 * building it again: what a drag does on every pointer move. Automatic hubs follow their members. A node that
 * stays is the same object as before, and so are the edges and loops, so nothing else is drawn again.
 */
export function moveNodes(board: Board, positions: ReadonlyMap<string, Point>, sizes = NO_SIZES): Board {
  if (positions.size === 0 && sizes.size === 0) return board;
  const moved = new Map<string, BoardNode>();
  let byId: Map<string, BoardNode> | null = null;
  const nodes = board.nodes.map((node) => {
    const to = node.placed
      ? positions.get(node.id)
      : // Nodes are in the order they were added, so the members of a hub come before it.
        node.around?.some((id) => moved.has(id))
        ? automaticHubAt(node.around.map((id) => moved.get(id) ?? (byId ??= new Map(board.nodes.map((n) => [n.id, n]))).get(id)!))
        : undefined;
    const stored = sizes.get(node.id);
    const { w, h } = stored ? nodeSize(node.shape === 'hub', stored) : node;
    const sized = stored ? isSized(stored) || undefined : node.sized;
    const { x, y } = to ?? node;
    if (x === node.x && y === node.y && w === node.w && h === node.h && sized === node.sized) return node;
    const next = { ...node, x, y, w, h, sized };
    moved.set(node.id, next);
    return next;
  });
  return moved.size === 0 ? board : { ...board, nodes };
}

/** source before target; otherwise slot order. */
function orderPair(roles: BoardRole[]): [BoardRole, BoardRole] {
  const [a, b] = roles;
  return a.roleName === ROLE_TARGET && b.roleName === ROLE_SOURCE ? [b, a] : [a, b];
}

/** Edges joining the same two nodes fan out symmetrically (straight when alone). */
function spreadParallelEdges(edges: BoardEdge[]): void {
  const groups = new Map<string, BoardEdge[]>();
  for (const edge of edges) {
    const key = edge.from < edge.to ? `${edge.from}|${edge.to}` : `${edge.to}|${edge.from}`;
    const group = groups.get(key) ?? [];
    group.push(edge);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.forEach((edge, i) => {
      // Offsets are measured on the canonical (sorted) direction so opposite edges don't overlap.
      const sign = edge.from < edge.to ? 1 : -1;
      edge.bend = sign * (i - (group.length - 1) / 2) * PARALLEL_GAP;
    });
  }
}

// ---------------------------------------------------------------- geometry

export interface Point {
  x: number;
  y: number;
}

/** Where the segment from the rectangle's center toward `toward` leaves the rectangle. */
export function clipToRect(rect: Pick<BoardNode, 'x' | 'y' | 'w' | 'h'>, toward: Point): Point {
  const c = nodeCenter(rect);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const scale = Math.min(
    dx === 0 ? Infinity : rect.w / 2 / Math.abs(dx),
    dy === 0 ? Infinity : rect.h / 2 / Math.abs(dy),
  );
  return { x: c.x + dx * Math.min(scale, 1), y: c.y + dy * Math.min(scale, 1) };
}

export interface EdgeGeometry {
  path: string;
  /** Label anchor: the drawn curve's midpoint. */
  mid: Point;
  start: Point;
  end: Point;
}

/** A quadratic curve between two nodes, clipped to their borders. */
export function edgeGeometry(from: BoardNode, to: BoardNode, bend: number): EdgeGeometry {
  const a = nodeCenter(from);
  const b = nodeCenter(to);
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  // Unit normal of a → b; the curve's apex sits `bend` px along it.
  const nx = -(b.y - a.y) / len;
  const ny = (b.x - a.x) / len;
  const control = { x: (a.x + b.x) / 2 + nx * bend * 2, y: (a.y + b.y) / 2 + ny * bend * 2 };
  const start = clipToRect(from, control);
  const end = clipToRect(to, control);
  // The drawn curve's own midpoint (t = 0.5), so labels and dots sit on it.
  const mid =
    bend === 0
      ? { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 }
      : { x: (start.x + 2 * control.x + end.x) / 4, y: (start.y + 2 * control.y + end.y) / 4 };
  const path =
    bend === 0
      ? `M ${start.x} ${start.y} L ${end.x} ${end.y}`
      : `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`;
  return { path, mid, start, end };
}

/** The control point of the curve an edge is drawn as; on a straight one, its middle. */
export function curveControl({ start, mid, end }: Pick<EdgeGeometry, 'start' | 'mid' | 'end'>): Point {
  return { x: 2 * mid.x - (start.x + end.x) / 2, y: 2 * mid.y - (start.y + end.y) / 2 };
}

/** A loop on the card's top-right corner; stacked loops grow outward. `curve`: its ends and control points. */
export function loopGeometry(node: BoardNode, index: number): { path: string; label: Point; curve: Record<'start' | 'out' | 'back' | 'end', Point> } {
  const reach = 44 + index * 22;
  const sx = node.x + node.w - 28;
  const sy = node.y;
  const ex = node.x + node.w;
  const ey = node.y + 22;
  return {
    path: `M ${sx} ${sy} C ${sx} ${sy - reach} ${ex + reach} ${ey} ${ex} ${ey}`,
    label: { x: ex + reach * 0.45, y: sy - reach * 0.45 },
    curve: { start: { x: sx, y: sy }, out: { x: sx, y: sy - reach }, back: { x: ex + reach, y: ey }, end: { x: ex, y: ey } },
  };
}

/** The middle of what stands for this entity on the board: its card or hub, or its line or loop. Null if nothing does. */
export function whereDrawn(board: Board, id: string): Point | null {
  const nodeOf = (nodeId: string) => board.nodes.find((node) => node.id === nodeId)!;
  const node = nodeOf(id);
  if (node) return nodeCenter(node);
  const edge = board.edges.find(({ kind, relationId }) => kind === 'link' && relationId === id);
  if (edge) return edgeGeometry(nodeOf(edge.from), nodeOf(edge.to), edge.bend).mid;
  const loop = board.loops.find(({ relationId }) => relationId === id);
  return loop ? loopGeometry(nodeOf(loop.nodeId), loop.index).label : null;
}

/** Room left round a card placed by freeSpot. */
const SPOT_GAP = 24;

/**
 * The middle of the free place nearest to `near` for a node of this size, so one added after another
 * doesn't cover it. `near` itself where the board is full for `reach` places on every side.
 */
export function freeSpot(nodes: ReadonlyArray<Pick<BoardNode, 'x' | 'y' | 'w' | 'h'>>, near: Point, { w, h }: { w: number; h: number }, reach = 20): Point {
  const spots: Point[] = [];
  for (let i = -reach; i <= reach; i++) for (let j = -reach; j <= reach; j++) spots.push({ x: near.x + i * (w + SPOT_GAP), y: near.y + j * (h + SPOT_GAP) });
  const distance = (spot: Point) => Math.hypot(spot.x - near.x, spot.y - near.y);
  spots.sort((a, b) => distance(a) - distance(b));
  const free = (spot: Point) => nodes.every((n) => Math.abs(n.x + n.w / 2 - spot.x) >= (n.w + w) / 2 || Math.abs(n.y + n.h / 2 - spot.y) >= (n.h + h) / 2);
  return spots.find(free) ?? near;
}

/** Positions for members dropped around a hub (`+N hidden`), on a ring below it. */
export function ringAround(hub: BoardNode, count: number): Point[] {
  const c = nodeCenter(hub);
  const radius = 170 + Math.max(0, count - 4) * 20;
  return Array.from({ length: count }, (_, i) => {
    // Spread over the lower half-circle first, so new cards don't land on the hub's existing edges above.
    const angle = Math.PI * (count === 1 ? 0.5 : 0.15 + (0.7 * i) / (count - 1));
    return { x: c.x + radius * Math.cos(angle) - CARD_W / 2, y: c.y + radius * Math.sin(angle) - CARD_H / 2 };
  });
}
