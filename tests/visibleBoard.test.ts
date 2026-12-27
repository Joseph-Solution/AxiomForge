// What a large board draws and moves (decision #97): the fast paths give what the full ones do.

import { describe, expect, test } from 'bun:test';
import { buildBoard, moveNodes, type Board, type BoardInput, type Point, type StoredSize } from '../src/canvas/board';
import { withPinned, type BoardData } from '../src/canvas/boardData';
import { drawnArea, visibleBoard, type Area } from '../src/canvas/visibleBoard';
import type { Entity } from '../src/core/types';
import type { BoardEntity, RoleWithTarget } from '../src/store/interface';

const entity = (id: string, kind: Entity['kind'] = 'note'): BoardEntity => ({
  id, kind, title: id, linkOrigin: kind === 'relation' ? 'explicit' : null, updatedAt: 1, deletedAt: null, plainText: '',
});
const at = (entityId: string, x: number, y: number) => ({ viewId: 'v', entityId, x, y, styleJson: '{}' });

function random(seed: number) {
  return (n: number) => (seed = (seed * 48271) % 2147483647) % n;
}

/** Cards, links (plain, parallel, to themselves), and relations of 3 or more members, some of them relations too. */
function randomBoard(next: (n: number) => number, cards: number): BoardData {
  const entities = new Map<string, BoardEntity>();
  const placements: BoardInput['placements'][number][] = [];
  for (let i = 0; i < cards; i++) {
    entities.set(`n${i}`, entity(`n${i}`));
    placements.push(at(`n${i}`, next(4000) - 2000, next(4000) - 2000));
  }
  const relations: BoardData['relations'] = [];
  for (let i = 0; i < cards * 2; i++) {
    const id = `r${i}`;
    const relation = entity(id, 'relation');
    const slots = [2, 2, 2, 3, 4][next(5)];
    const roles = Array.from({ length: slots }, (_, slot): RoleWithTarget<BoardEntity> => {
      // A member may be a relation made before, so automatic hubs depend on each other.
      const target = next(4) === 0 && i > 0 ? entity(`r${next(i)}`, 'relation') : entity(next(12) === 0 ? 'elsewhere' : `n${next(cards)}`);
      return { id: `${id}-${slot}`, relationId: id, targetId: target.id, targetBlockId: null, roleName: ['source', 'target'][slot] ?? `role ${slot}`, sortOrder: slot, target, active: true };
    });
    relations.push({ relation, roles });
    if (next(6) === 0) {
      entities.set(id, relation);
      placements.push(at(id, next(4000) - 2000, next(4000) - 2000));
    }
  }
  return { placements, entities, relations };
}

/** What a move or a resize should give: the board built from placements at the new positions and sizes. */
function rebuilt(data: BoardData, positions: ReadonlyMap<string, Point>, sizes: ReadonlyMap<string, StoredSize> = new Map()): Board {
  const pinned = withPinned(data, [...positions.keys()].filter((id) => !data.placements.some((p) => p.entityId === id)));
  return buildBoard({ ...pinned, placements: pinned.placements.map((p) => ({ ...p, ...positions.get(p.entityId), ...sizes.get(p.entityId) })) });
}

const byId = (board: Board) => new Map(board.nodes.map((node) => [node.id, node]));

describe('moveNodes', () => {
  test('gives the board that building it from the new positions gives, for placed nodes and automatic hubs', () => {
    let [followed, pinned, resizedHubs] = [0, 0, 0];
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed * 7919);
      const data = randomBoard(next, 3 + next(10));
      const start = buildBoard(data);
      const positions = new Map<string, Point>();
      for (let i = 0; i < 1 + next(3); i++) positions.set(start.nodes[next(start.nodes.length)].id, { x: next(3000), y: next(3000) });
      const unplaced = [...positions.keys()].filter((id) => !byId(start).get(id)!.placed); // in the drag's order, as Whiteboard.tsx
      const base = buildBoard(withPinned(data, unplaced));
      const moved = moveNodes(base, positions);
      expect([seed, moved]).toEqual([seed, rebuilt(data, positions)]);
      // Cards of another size too, out of the range and back to the default among them.
      const cards = base.nodes.filter((node) => node.shape === 'card');
      const sizes = new Map<string, StoredSize>();
      for (let i = 0; i < 1 + next(3); i++) {
        sizes.set(cards[next(cards.length)].id, next(5) === 0 ? { width: null, height: null } : { width: next(900) - 100, height: next(700) - 100 });
      }
      const sized = moveNodes(base, positions, sizes);
      expect([seed, sized]).toEqual([seed, rebuilt(data, positions, sizes)]);
      resizedHubs += moveNodes(base, new Map(), sizes).nodes.filter((node) => !node.placed && node !== byId(base).get(node.id)).length;
      pinned += unplaced.length;
      followed += moved.nodes.filter((node) => !node.placed && node !== byId(base).get(node.id)).length;
    }
    expect(followed).toBeGreaterThan(20); // hubs did follow their members
    expect(pinned).toBeGreaterThan(5); // and some were dragged themselves
    expect(resizedHubs).toBeGreaterThan(20); // and followed a member that only changed its size
  });

  test('keeps every node that stays, and all edges, as the same objects; a move to where it is changes nothing', () => {
    const data: BoardData = {
      placements: [at('a', 0, 0), at('b', 500, 0), at('c', 0, 500)],
      entities: new Map(['a', 'b', 'c'].map((id) => [id, entity(id)])),
      relations: [],
    };
    const board = buildBoard(data);
    const moved = moveNodes(board, new Map([['b', { x: 510, y: 5 }]]));
    expect(moved.nodes[0]).toBe(board.nodes[0]);
    expect(moved.nodes[2]).toBe(board.nodes[2]);
    expect(moved.nodes[1]).toMatchObject({ id: 'b', x: 510, y: 5 });
    expect(moved.edges).toBe(board.edges);
    expect(moveNodes(board, new Map([['b', { x: 500, y: 0 }]]))).toBe(board);
    expect(moveNodes(board, new Map([['gone', { x: 1, y: 1 }]]))).toBe(board);
    expect(moveNodes(board, new Map())).toBe(board);
    const sized = moveNodes(board, new Map(), new Map([['b', { width: 300, height: 100 }]]));
    expect(sized.nodes[0]).toBe(board.nodes[0]);
    expect(sized.nodes[1]).toMatchObject({ x: 500, y: 0, w: 300, h: 100, sized: true });
    expect(sized.edges).toBe(board.edges);
    expect(moveNodes(board, new Map(), new Map([['b', { width: null, height: null }]]))).toBe(board);
    // The default's measures stored are still a size of its own.
    expect(moveNodes(board, new Map(), new Map([['b', { width: 200, height: 76 }]])).nodes[1]).toMatchObject({ w: 200, h: 76, sized: true });
  });
});

describe('drawnArea', () => {
  const size = { width: 900, height: 600 };
  const shown = ({ x, y, k }: { x: number; y: number; k: number }): Area => ({ left: -x / k, top: -y / k, right: (size.width - x) / k, bottom: (size.height - y) / k });

  test('holds what the view shows and at least a quarter of a view more on every side, at any pan and zoom', () => {
    const next = random(17);
    for (let i = 0; i < 500; i++) {
      const viewport = { x: next(200_000) - 100_000, y: next(200_000) - 100_000, k: 0.1 + next(190) / 100 };
      const [area, view] = [drawnArea(viewport, size), shown(viewport)];
      const [w, h] = [view.right - view.left, view.bottom - view.top];
      expect(area.left).toBeLessThanOrEqual(view.left - w / 4);
      expect(area.right).toBeGreaterThanOrEqual(view.right + w / 4);
      expect(area.top).toBeLessThanOrEqual(view.top - h / 4);
      expect(area.bottom).toBeGreaterThanOrEqual(view.bottom + h / 4);
      expect(area.right - area.left).toBeLessThanOrEqual(w * 5); // and not much more
    }
  });

  test('stays the same through small pans, so nothing is worked out again', () => {
    const areas = new Set(Array.from({ length: 100 }, (_, i) => JSON.stringify(drawnArea({ x: -i, y: 0, k: 1 }, size))));
    expect(areas.size).toBeLessThanOrEqual(2);
  });

  test('a view without a size (not laid out yet) gives a usable area', () => {
    expect(Object.values(drawnArea({ x: 0, y: 0, k: 1 }, { width: 0, height: 0 })).every(Number.isFinite)).toBe(true);
  });
});

describe('visibleBoard', () => {
  const area: Area = { left: 0, top: 0, right: 1000, bottom: 1000 };
  const boardOf = (positions: Record<string, [number, number]>, links: Array<[id: string, from: string, to: string]>) => {
    const ids = Object.keys(positions);
    return buildBoard({
      placements: ids.map((id) => at(id, ...positions[id])),
      entities: new Map(ids.map((id) => [id, entity(id)])),
      relations: links.map(([id, from, to]) => ({
        relation: entity(id, 'relation'),
        roles: [from, to].map((target, slot) => ({ id: `${id}-${slot}`, relationId: id, targetId: target, targetBlockId: null, roleName: ['source', 'target'][slot], sortOrder: slot, target: entity(target), active: true })),
      })),
    });
  };
  const drawnIds = (board: Board, keep: string[] = []) => {
    const drawn = visibleBoard(board, byId(board), area, new Set(keep));
    return {
      nodes: drawn.nodes.map((n) => n.id),
      edges: drawn.edges.map((d) => d.edge.id),
      labels: drawn.labels.map((d) => d.edge.id),
      loops: drawn.loops.map((d) => d.loop.id),
    };
  };

  test('draws the cards in the area and those half in it, not the others', () => {
    const board = boardOf({ inside: [100, 100], edge: [-190, 0], badge: [100, -90], far: [5000, 0], above: [0, -3000] }, []);
    expect(drawnIds(board).nodes).toEqual(['inside', 'edge', 'badge']);
  });

  test('an edge across the area is drawn even with both ends outside it; one that stays outside is not', () => {
    const board = boardOf(
      { west: [-3000, 400], east: [3000, 400], northwest: [-3000, -3000], northeast: [3000, -3000], inside: [10, 10] },
      [['across', 'west', 'east'], ['above', 'northwest', 'northeast'], ['in', 'inside', 'east']],
    );
    const drawn = drawnIds(board);
    expect(drawn.nodes).toEqual(['inside']);
    expect(drawn.edges).toEqual(['across', 'in']);
    expect(drawn.labels).toEqual(['across']); // the middle of "in" is past the right side
  });

  test('a curved edge is drawn when only its bend is in the area', () => {
    // Parallel links just above it: the outer ones bend down into it.
    const links = Array.from({ length: 9 }, (_, i): [string, string, string] => [`p${i}`, 'a', 'b']);
    const board = boardOf({ a: [0, -150], b: [600, -150] }, links);
    const edges = drawnIds(board).edges;
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.length).toBeLessThan(9);
  });

  test('a self-link goes with its card', () => {
    const board = boardOf({ near: [0, 0], far: [9000, 0] }, [['loop', 'near', 'near'], ['away', 'far', 'far']]);
    expect(drawnIds(board).loops).toEqual(['loop']);
  });

  test('what is dragged or focused is drawn wherever it is', () => {
    const board = boardOf({ near: [0, 0], far: [9000, 0], other: [9000, 900] }, [['link', 'far', 'other'], ['loop', 'far', 'far']]);
    expect(drawnIds(board)).toEqual({ nodes: ['near'], edges: [], labels: [], loops: [] });
    expect(drawnIds(board, ['far']).nodes).toEqual(['near', 'far']);
    expect(drawnIds(board, ['link', 'loop'])).toEqual({ nodes: ['near'], edges: ['link'], labels: ['link'], loops: ['loop'] });
  });

  test('an edge’s geometry is the same object until one of its ends moves', () => {
    const board = boardOf({ a: [0, 0], b: [500, 0], c: [500, 500] }, [['ab', 'a', 'b'], ['bc', 'b', 'c']]);
    const geometry = (shown: Board) => new Map(visibleBoard(shown, byId(shown), area, new Set()).edges.map((d) => [d.edge.id, d.geometry]));
    const before = geometry(board);
    const after = geometry(moveNodes(board, new Map([['a', { x: 20, y: 20 }]])));
    expect(after.get('bc')).toBe(before.get('bc')!);
    expect(after.get('ab')).not.toBe(before.get('ab')!);
    expect(after.get('ab')).not.toEqual(before.get('ab')!);
  });
});
