import { describe, expect, test } from 'bun:test';
import { textDoc } from '../src/core/tiptap';
import {
  CARD_H,
  CARD_W,
  HUB_W,
  buildBoard,
  clipToRect,
  edgeGeometry,
  freeSpot,
  isHiddenPlacement,
  loopGeometry,
  nodeCenter,
  ringAround,
  whereDrawn,
  withHidden,
  type BoardNode,
} from '../src/canvas/board';
import { defaultWhiteboardId, loadBoardData, placementAt, showOnBoard } from '../src/canvas/boardData';
import type { IndexedDbStore } from '../src/store/indexedDbStore';
import { addEntity, newStore } from './helpers';

async function setup() {
  const store = await newStore();
  const viewId = await defaultWhiteboardId(store);
  const place = (id: string, x = 0, y = 0, kind: 'note' | 'relation' = 'note') =>
    store.savePlacement(placementAt(viewId, { id, kind }, { x, y }));
  const board = async () => buildBoard(await loadBoardData(store, viewId));
  return { store, viewId, place, board };
}

async function notes(store: IndexedDbStore, ...names: string[]) {
  return Promise.all(names.map((name) => addEntity(store, name, { title: name })));
}

describe('placements', () => {
  test('placementAt centers a card or a hub on the point', () => {
    expect(placementAt('v', { id: 'n', kind: 'note' }, { x: 500, y: 300 })).toMatchObject({
      x: 500 - CARD_W / 2,
      y: 300 - CARD_H / 2,
    });
    expect(placementAt('v', { id: 'r', kind: 'relation' }, { x: 500, y: 300 }).x).toBe(500 - HUB_W / 2);
  });

  test('moving an existing placement keeps its size and style', () => {
    const existing = { viewId: 'v', entityId: 'n', x: 0, y: 0, width: 300, height: 120, styleJson: '{"color":"blue"}' };
    expect(placementAt('v', { id: 'n', kind: 'note' }, { x: 500, y: 300 }, existing)).toMatchObject({
      x: 350,
      y: 240,
      width: 300,
      height: 120,
      styleJson: '{"color":"blue"}',
    });
  });
});

describe('canvas rendering rules', () => {
  test('a bare 2-node link is one directed edge, drawn only when both ends are on the board', async () => {
    const { store, place, board } = await setup();
    const [a, b] = await notes(store, 'A', 'B');
    const link = await store.createBinaryLink(a, b);
    await place(a);
    expect((await board()).edges).toHaveLength(0);

    await place(b, 400, 0);
    const { nodes, edges } = await board();
    expect(nodes.map((n) => [n.id, n.shape])).toEqual(
      expect.arrayContaining([
        [a, 'card'],
        [b, 'card'],
      ]),
    );
    expect(edges).toEqual([
      expect.objectContaining({ relationId: link.id, kind: 'link', from: a, to: b, label: '', directed: true, expandable: false }),
    ]);
  });

  test('a titled link shows its title and can be expanded into a hub card with spokes', async () => {
    const { store, place, board } = await setup();
    const [a, b] = await notes(store, 'A', 'B');
    const link = await store.createBinaryLink(a, b, { label: 'supports' });
    await place(a);
    await place(b, 400, 0);
    expect((await board()).edges[0]).toMatchObject({ label: 'supports', expandable: true });

    await place(link.id, 200, 150, 'relation'); // expanded
    const { nodes, edges } = await board();
    expect(nodes.find((n) => n.id === link.id)).toMatchObject({ shape: 'hub', placed: true, label: 'supports' });
    expect(edges.map((e) => [e.kind, e.from, e.to, e.label])).toEqual([
      ['spoke', link.id, a, 'source'],
      ['spoke', link.id, b, 'target'],
    ]);
  });

  test('custom role pairs are undirected and labelled with both roles', async () => {
    const { store, place, board } = await setup();
    const [a, b] = await notes(store, 'A', 'B');
    await store.createRelation({
      roles: [
        { targetId: a, roleName: 'parent' },
        { targetId: b, roleName: 'child' },
      ],
    });
    await place(a);
    await place(b, 400, 0);
    expect((await board()).edges[0]).toMatchObject({ label: 'parent · child', directed: false });
  });

  test('a self-link is a loop on its card; several loops stack', async () => {
    const { store, place, board } = await setup();
    const [a] = await notes(store, 'A');
    const first = await store.createBinaryLink(a, a);
    const second = await store.createBinaryLink(a, a, { label: 'refines' });
    await place(a);
    const { edges, loops } = await board();
    expect(edges).toHaveLength(0);
    expect(loops.map((l) => [l.relationId, l.nodeId, l.label, l.index]).sort()).toEqual(
      [
        [first.id, a, '', expect.any(Number)],
        [second.id, a, 'refines', expect.any(Number)],
      ].sort(),
    );
    expect(loops.map((l) => l.index).sort()).toEqual([0, 1]);
    // Only the one made explicitly (the name upgrades it) can be deleted from its menu.
    expect(loops.find((l) => l.relationId === first.id)!.deletable).toBeUndefined();
    expect(loops.find((l) => l.relationId === second.id)!.deletable).toBe(true);
  });

  test('N-ary: an automatic hub once 2 members are placed, spokes to placed members, +N hidden', async () => {
    const { store, place, board } = await setup();
    const [a, b, c] = await notes(store, 'A', 'B', 'C');
    const claim = await store.createRelation({
      title: 'Claim',
      roles: [
        { targetId: a, roleName: 'claim' },
        { targetId: b, roleName: 'evidence' },
        { targetId: c, roleName: 'evidence' },
      ],
    });
    await place(a);
    expect((await board()).nodes.map((n) => n.id)).toEqual([a]); // 1 member: no hub yet

    await place(b, 400, 0);
    const { nodes, edges } = await board();
    const hub = nodes.find((n) => n.id === claim.id)!;
    expect(hub).toMatchObject({ shape: 'hub', placed: false, label: 'Claim', hidden: [c] });
    expect(edges.map((e) => [e.kind, e.to, e.label])).toEqual([
      ['spoke', a, 'claim'],
      ['spoke', b, 'evidence'],
    ]);
    // Never pairwise edges between members.
    expect(edges.every((e) => e.from === claim.id)).toBe(true);

    await place(c, 200, 300);
    expect((await board()).nodes.find((n) => n.id === claim.id)!.hidden).toEqual([]);
  });

  test('a deleted member keeps an N-ary relation a hub (spokes to the members left)', async () => {
    const { store, place, board } = await setup();
    const [a, b, c] = await notes(store, 'A', 'B', 'C');
    const claim = await store.createRelation({
      title: 'Claim',
      roles: [a, b, c].map((targetId) => ({ targetId, roleName: 'member' })),
    });
    await place(a);
    await place(b, 400, 0);
    await store.deleteEntity(c);
    const { nodes, edges } = await board();
    expect(nodes.find((n) => n.id === claim.id)).toMatchObject({ shape: 'hub', hidden: [] });
    expect(edges.map((e) => [e.kind, e.to])).toEqual([
      ['spoke', a],
      ['spoke', b],
    ]);
  });

  test('an automatic hub counts as a member of a relation about it', async () => {
    const { store, place, board } = await setup();
    const [a, b, c, d] = await notes(store, 'A', 'B', 'C', 'D');
    const member = (targetId: string) => ({ targetId, roleName: 'member' });
    const child = await store.createRelation({ roles: [a, b, c].map(member) });
    const parent = await store.createRelation({ roles: [child.id, a, d].map(member) });
    await place(a);
    await place(b, 400, 0);
    const { nodes, edges } = await board();
    expect(nodes.find((n) => n.id === child.id)?.shape).toBe('hub');
    expect(nodes.find((n) => n.id === parent.id)).toMatchObject({ shape: 'hub', placed: false, hidden: [d] });
    expect(edges.some((e) => e.from === parent.id && e.to === child.id)).toBe(true);
  });

  test('a self-link on an automatic hub is loaded and drawn as a loop', async () => {
    const { store, place, board } = await setup();
    const [a, b, c] = await notes(store, 'A', 'B', 'C');
    const hub = await store.createRelation({ roles: [a, b, c].map((targetId) => ({ targetId, roleName: 'member' })) });
    const loop = await store.createBinaryLink(hub.id, hub.id);
    await place(a);
    await place(b, 400, 0);
    expect((await board()).loops).toEqual([expect.objectContaining({ relationId: loop.id, nodeId: hub.id })]);
  });

  test('a slot pointing at its own relation is a role-labelled loop on the hub', async () => {
    const { store, place, board } = await setup();
    const relation = await store.createRelation({ title: 'Self' });
    await store.linkRole({ relationId: relation.id, targetId: relation.id, roleName: 'reflexive' });
    await place(relation.id, 0, 0, 'relation');
    const { edges, loops } = await board();
    expect(edges).toHaveLength(0);
    expect(loops).toEqual([expect.objectContaining({ nodeId: relation.id, label: 'reflexive', index: 0 })]);
  });

  test('only a hub that would come back automatically is hidden on removal', async () => {
    const { store, place, board } = await setup();
    const [a, b, c] = await notes(store, 'A', 'B', 'C');
    const nary = await store.createRelation({ roles: [a, b, c].map((targetId) => ({ targetId, roleName: 'member' })) });
    const link = await store.createBinaryLink(a, b, { label: 'pair' });
    await place(a);
    await place(b, 400, 0);
    await place(link.id, 200, 200, 'relation'); // expanded 2-node link: × collapses it to an edge
    const flags = (await board()).nodes.map((n) => [n.id, n.hideOnRemove]);
    expect(flags).toEqual(
      expect.arrayContaining([
        [a, false],
        [link.id, false],
        [nary.id, true], // automatic
      ]),
    );
    await place(nary.id, 200, -200, 'relation'); // pinned: still comes back if unpinned
    expect((await board()).nodes.find((n) => n.id === nary.id)?.hideOnRemove).toBe(true);
  });

  test('a hidden N-ary relation leaves the board with its spokes; placing it again shows it', async () => {
    const { store, viewId, place, board } = await setup();
    const [a, b, c] = await notes(store, 'A', 'B', 'C');
    const nary = await store.createRelation({ roles: [a, b, c].map((targetId) => ({ targetId, roleName: 'member' })) });
    await place(a);
    await place(b, 400, 0);
    await store.savePlacement({ viewId, entityId: nary.id, x: 0, y: 0, styleJson: withHidden('{}', true) });
    const hidden = await board();
    expect(hidden.nodes.map((n) => n.id).sort()).toEqual([a, b].sort());
    expect(hidden.edges).toHaveLength(0);

    const [stored] = (await store.getPlacements(viewId)).filter((p) => p.entityId === nary.id);
    await store.savePlacement(placementAt(viewId, { id: nary.id, kind: 'relation' }, { x: 200, y: 300 }, stored));
    const shown = await board();
    expect(shown.nodes.find((n) => n.id === nary.id)).toMatchObject({ shape: 'hub', placed: true });
    expect(shown.edges).toHaveLength(2);
  });

  test('a hidden 2-node link loses its edge too', async () => {
    const { store, viewId, place, board } = await setup();
    const [a, b] = await notes(store, 'A', 'B');
    const link = await store.createBinaryLink(a, b);
    await place(a);
    await place(b, 400, 0);
    await store.savePlacement({ viewId, entityId: link.id, x: 0, y: 0, styleJson: withHidden('{}', true) });
    expect((await board()).edges).toHaveLength(0);
  });

  test('a unary relation is drawn only when placed itself', async () => {
    const { store, place, board } = await setup();
    const [a] = await notes(store, 'A');
    const axiom = await store.createRelation({ title: 'Axiom', roles: [{ targetId: a, roleName: 'subject' }] });
    await place(a);
    expect((await board()).nodes).toHaveLength(1);
    await place(axiom.id, 0, 200, 'relation');
    const { nodes, edges } = await board();
    expect(nodes).toHaveLength(2);
    expect(edges.map((e) => e.label)).toEqual(['subject']);
  });

  test('a deleted entity leaves the board but keeps its placement; restoring brings it back', async () => {
    const { store, place, board } = await setup();
    const [a, b] = await notes(store, 'A', 'B');
    await store.createBinaryLink(a, b, { label: 'kept' });
    await place(a);
    await place(b, 400, 0);
    await store.deleteEntity(b);
    expect((await board()).nodes.map((n) => n.id)).toEqual([a]);
    expect((await board()).edges).toHaveLength(0);
    await store.restoreEntity(b);
    const restored = await board();
    expect(restored.nodes).toHaveLength(2);
    expect(restored.edges).toHaveLength(1);
  });

  test('a removed chip removes its edge', async () => {
    const { store, place, board } = await setup();
    const [a, b] = await notes(store, 'A', 'B');
    await store.createBinaryLink(a, b);
    await place(a);
    await place(b, 400, 0);
    await store.saveContent(a, textDoc('no chip')); // the bare link's chip is gone
    expect((await board()).edges).toHaveLength(0);
  });
});

describe('hidden flag', () => {
  test('is stored in the placement style, next to other style keys', () => {
    const style = withHidden('{"color":"blue"}', true);
    expect(JSON.parse(style)).toEqual({ color: 'blue', hidden: true });
    expect(isHiddenPlacement({ styleJson: style })).toBe(true);
    expect(JSON.parse(withHidden(style, false))).toEqual({ color: 'blue' });
    expect(isHiddenPlacement({ styleJson: '{}' })).toBe(false);
    expect(isHiddenPlacement({ styleJson: 'not json' })).toBe(false);
  });
});

describe('geometry', () => {
  const node = (x: number, y: number): BoardNode =>
    ({ id: `${x},${y}`, x, y, w: 200, h: 80 }) as BoardNode;

  test('edges are clipped to card borders', () => {
    const a = node(0, 0);
    expect(clipToRect(a, { x: 1000, y: 40 })).toEqual({ x: 200, y: 40 });
    expect(clipToRect(a, { x: 100, y: -500 })).toEqual({ x: 100, y: 0 });
  });

  test('opposite parallel links bulge to opposite sides', async () => {
    const { store, place, board } = await setup();
    const [a, b] = await notes(store, 'A', 'B');
    await store.createBinaryLink(a, b);
    await store.createBinaryLink(b, a);
    await place(a);
    await place(b, 400, 0);
    const { nodes, edges } = await board();
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const mids = edges.map((e) => edgeGeometry(byId.get(e.from)!, byId.get(e.to)!, e.bend).mid.y);
    expect(edges.every((e) => e.bend !== 0)).toBe(true);
    // Both cards are centered on y = 0.
    expect(Math.sign(mids[0])).toBe(-Math.sign(mids[1]));
  });

  test('labels sit on the drawn curve, also for 3+ parallel links', async () => {
    const { store, place, board } = await setup();
    const [a, b] = await notes(store, 'A', 'B');
    await store.createBinaryLink(a, b);
    await store.createBinaryLink(b, a);
    await store.createBinaryLink(a, b);
    await place(a);
    await place(b, 400, 0);
    const { nodes, edges } = await board();
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const mids = edges.map((e) => {
      const { path, mid } = edgeGeometry(byId.get(e.from)!, byId.get(e.to)!, e.bend);
      const n = path.match(/-?[\d.]+/g)!.map(Number);
      const onCurve =
        n.length === 6 // M sx sy Q cx cy ex ey: the point at t = 0.5
          ? { x: (n[0] + 2 * n[2] + n[4]) / 4, y: (n[1] + 2 * n[3] + n[5]) / 4 }
          : { x: (n[0] + n[2]) / 2, y: (n[1] + n[3]) / 2 };
      expect(mid.x).toBeCloseTo(onCurve.x);
      expect(mid.y).toBeCloseTo(onCurve.y);
      return Math.round(mid.y);
    });
    // Symmetric lanes: one straight through the middle, one on each side.
    const top = Math.max(...mids);
    expect(top).toBeGreaterThan(0);
    expect([...mids].sort((p, q) => p - q)).toEqual([-top, 0, top]);
  });

  test('where a card, a hub, a line and a loop are; nothing for what isn’t drawn', async () => {
    const { store, place, board } = await setup();
    const [a, b, c] = await notes(store, 'A', 'B', 'C');
    const link = await store.createBinaryLink(a, b);
    await store.createBinaryLink(b, a); // beside it, so both are curves
    const self = await store.createBinaryLink(a, a);
    const hub = await store.createRelation({ roles: [a, b, c].map((targetId, i) => ({ targetId, roleName: `r${i}` })) });
    await place(a);
    await place(b, 600, 0);
    const drawn = await board();
    const nodeOf = (id: string) => drawn.nodes.find((n) => n.id === id)!;
    const edge = drawn.edges.find((e) => e.relationId === link.id)!;
    expect(whereDrawn(drawn, b)).toEqual({ x: 600, y: 0 });
    expect(whereDrawn(drawn, hub.id)).toEqual(nodeCenter(nodeOf(hub.id))); // not one of its spokes
    expect(edge.bend).not.toBe(0);
    expect(whereDrawn(drawn, link.id)).toEqual(edgeGeometry(nodeOf(edge.from), nodeOf(edge.to), edge.bend).mid);
    expect(whereDrawn(drawn, self.id)).toEqual(loopGeometry(nodeOf(a), 0).label);
    expect(whereDrawn(drawn, c)).toBeNull();
  });

  test('the nearest free place: never over a card, and the middle itself on a board that is full', () => {
    const size = { w: CARD_W, h: CARD_H };
    const at = { x: 1000, y: 500 };
    expect(freeSpot([], at, size)).toEqual(at);
    const taken: Array<{ x: number; y: number; w: number; h: number }> = [];
    for (let i = 0; i < 30; i++) {
      const spot = freeSpot(taken, at, size);
      const box = { x: spot.x - CARD_W / 2, y: spot.y - CARD_H / 2, w: CARD_W, h: CARD_H };
      expect(taken.some((t) => t.x < box.x + box.w && box.x < t.x + t.w && t.y < box.y + box.h && box.y < t.y + t.h)).toBe(false);
      taken.push(box);
    }
    expect(Math.max(...taken.map((t) => Math.hypot(t.x + CARD_W / 2 - at.x, t.y + CARD_H / 2 - at.y)))).toBeLessThan(900); // close by
    expect(freeSpot([{ x: -1e6, y: -1e6, w: 2e6, h: 2e6 }], at, size)).toEqual(at);
  });

  test('Show on the whiteboard: writes nothing for what is there, adds what isn’t, and brings back what is hidden where it was', async () => {
    const { store, viewId, place } = await setup();
    const [a, b, c, d] = await notes(store, 'A', 'B', 'C', 'D');
    const link = await store.createBinaryLink(a, b);
    const hub = await store.createRelation({ title: 'Hub', roles: [a, b, d].map((targetId, i) => ({ targetId, roleName: `r${i}` })) });
    await place(a, 0, 0);
    await place(b, 600, 0);
    const show = async (id: string, kind: 'note' | 'relation', middle = { x: 0, y: 0 }) => {
      const data = await loadBoardData(store, viewId);
      return showOnBoard(viewId, { id, kind, name: '' }, data, buildBoard(data), middle);
    };
    expect(await show(b, 'note')).toEqual({ at: { x: 600, y: 0 } });
    expect(await show(link.id, 'relation')).toEqual({ at: { x: 300, y: 0 } }); // its line, not a hub over it
    expect((await show(hub.id, 'relation')).placement).toBeUndefined(); // an automatic hub isn't pinned by looking at it

    const added = await show(c, 'note'); // the middle is taken by A
    expect(added.hidden).toBeUndefined();
    expect(added.at).not.toEqual({ x: 0, y: 0 });
    expect(added.placement).toEqual(placementAt(viewId, { id: c, kind: 'note' }, added.at));

    await place(c, 900, 900);
    await store.deleteEntity(c); // the board as it was read before the restore
    expect(await show(c, 'note')).toEqual({ at: { x: 900, y: 900 } }); // its place is kept, not another given

    const stored = { viewId, entityId: hub.id, x: 250, y: 300, width: 180, height: 50, styleJson: '{"hidden":true,"color":"blue"}' };
    await store.savePlacement(stored);
    expect(await show(hub.id, 'relation')).toEqual({ at: { x: 340, y: 325 }, placement: { ...stored, styleJson: '{"color":"blue"}' }, hidden: true });
  });

  test('hidden members land on a ring below the hub', () => {
    const hub = { ...node(0, 0), w: HUB_W, h: 44 };
    const spots = ringAround(hub, 3);
    expect(spots).toHaveLength(3);
    expect(spots.every((s) => s.y + CARD_H / 2 > 22)).toBe(true);
  });
});
