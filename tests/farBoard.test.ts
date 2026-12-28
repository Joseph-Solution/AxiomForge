// A large board zoomed far out (decision #129): when it is painted, what is under a point, and what the painting shows.

import { describe, expect, test } from 'bun:test';
import { buildBoard, curveControl, loopGeometry, type Board, type BoardNode, type Point } from '../src/canvas/board';
import { FAR_PIECES, FAR_ZOOM, NAMES_ZOOM, gridSpacing, isFar, lineAt, onlyPieces, paintBoard, pieceAt, shortName, type FarColours } from '../src/canvas/farBoard';
import { visibleBoard, type DrawnBoard } from '../src/canvas/visibleBoard';
import type { Entity } from '../src/core/types';
import type { BoardEntity } from '../src/store/interface';
import { MIN_ZOOM } from '../src/ui/viewState';

const entity = (id: string, kind: Entity['kind'] = 'note'): BoardEntity => ({
  id, kind, title: id, linkOrigin: kind === 'relation' ? 'explicit' : null, updatedAt: 1, deletedAt: null, plainText: '',
});

/** Cards at these places, and relations between them: 2 members a link (the same twice a loop), 3 or more a hub. */
function boardOf(places: Record<string, [number, number]>, relations: Record<string, string[]> = {}): Board {
  const ids = Object.keys(places);
  return buildBoard({
    placements: ids.map((id) => ({ viewId: 'v', entityId: id, x: places[id][0], y: places[id][1], styleJson: '{}' })),
    entities: new Map(ids.map((id) => [id, entity(id)])),
    relations: Object.entries(relations).map(([id, members]) => ({
      relation: entity(id, 'relation'),
      roles: members.map((target, slot) => ({
        id: `${id}-${slot}`, relationId: id, targetId: target, targetBlockId: null, roleName: members.length > 2 ? `role ${slot}` : ['source', 'target'][slot], sortOrder: slot, target: entity(target), active: true,
      })),
    })),
  });
}
const everything = { left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 };
const drawnOf = (board: Board, area = everything): DrawnBoard => visibleBoard(board, new Map(board.nodes.map((n) => [n.id, n])), area, new Set());

describe('when a board is painted', () => {
  const pieces = (count: number) => ({ nodes: Array(count - 2).fill(null), edges: [null], loops: [null] }) as unknown as Board;

  test('only a large one, and only zoomed far out', () => {
    expect(isFar(FAR_ZOOM - 0.01, pieces(FAR_PIECES + 1))).toBe(true);
    expect(isFar(FAR_ZOOM, pieces(FAR_PIECES + 1))).toBe(false);
    expect(isFar(1, pieces(50_000))).toBe(false);
    expect(isFar(MIN_ZOOM, pieces(FAR_PIECES))).toBe(false); // a small board keeps its elements at any zoom
  });

  test('the dots behind it never run together, at any zoom', () => {
    expect(gridSpacing(1)).toBe(24);
    expect(gridSpacing(0.5)).toBe(12);
    for (let k = MIN_ZOOM; k <= 2; k += 0.001) {
      expect(gridSpacing(k)).toBeGreaterThanOrEqual(6);
      expect(gridSpacing(k)).toBeLessThanOrEqual(48);
    }
  });
});

describe('pieceAt', () => {
  const board = boardOf(
    { a: [0, 0], b: [600, 0], over: [150, 40], c: [0, 600], d: [600, 600] },
    { link: ['a', 'b'], loop: ['c', 'c'], hub: ['b', 'c', 'd'] },
  );
  const drawn = drawnOf(board);
  const at = (x: number, y: number) => pieceAt(drawn, { x, y });

  test('finds a card anywhere in it, its borders too, and nothing beside it or in a rounded corner', () => {
    expect([at(8, 0), at(0, 38), at(100, 10), at(600, 38), at(700, 76), at(800, 38)]).toEqual(['a', 'a', 'a', 'b', 'b', 'b']);
    expect([at(0, 0), at(-1, 38), at(801, 38), at(100, 300)]).toEqual([null, null, null, null]);
  });

  test('where cards overlap, the one drawn last, as on the page', () => {
    expect(at(180, 60)).toBe('over');
    expect(at(140, 60)).toBe('a');
  });

  test('the dot of a line, of a loop and of a spoke, by the id its element has; a card over a dot wins', () => {
    const edge = drawn.labels.find((l) => l.edge.id === 'link')!;
    const { mid } = edge.geometry;
    expect(at(mid.x, mid.y)).toBe('link');
    expect([at(mid.x + 9, mid.y - 9), at(mid.x + 10, mid.y)]).toEqual(['link', null]);
    const { label } = loopGeometry(board.nodes.find((n) => n.id === 'c')!, 0);
    expect(at(label.x, label.y)).toBe('loop');
    const spoke = drawn.labels.find((l) => l.edge.id === 'hub-2')!.geometry.mid;
    expect(at(spoke.x, spoke.y)).toBe('hub-2');
    const covered = boardOf({ a: [0, 0], b: [600, 0], over: [mid.x - 100, mid.y - 38] }, { link: ['a', 'b'] });
    expect(pieceAt(drawnOf(covered), mid)).toBe('over');
  });

  test('an automatic hub, by the relation it stands for, and its rounded corner lets through what lies beneath', () => {
    const hub = board.nodes.find((n) => n.shape === 'hub')!;
    expect(at(hub.x + hub.w / 2, hub.y + hub.h / 2)).toBe('hub');
    // Top-left transparent corner of the pill (radius h / 2 = 22) over nothing: null.
    const corner = { x: hub.x + 2, y: hub.y + 2 };
    expect(at(corner.x, corner.y)).toBeNull();
    // Same hub corner over a card: finds the card beneath.
    const overCard = drawnOf(boardOf({ b: [600, 0], c: [0, 600], d: [600, 600], under: [hub.x - 20, hub.y - 20] }, { hub: ['b', 'c', 'd'] }));
    const h1 = overCard.nodes.find((n) => n.shape === 'hub')!;
    expect(pieceAt(overCard, { x: h1.x + 2, y: h1.y + 2 })).toBe('under');
    // Same hub corner over a line: pieceAt returns null and lineAt hits the visible line.
    const overLine = drawnOf(boardOf({ l: [0, h1.y - 34], r: [900, h1.y - 34], b: [600, 0], c: [0, 600], d: [600, 600] }, { across: ['l', 'r'], hub: ['b', 'c', 'd'] }));
    const h2 = overLine.nodes.find((n) => n.shape === 'hub')!;
    const cornerOnLine = { x: h2.x + 3, y: h2.y + 4 };
    expect(pieceAt(overLine, cornerOnLine)).toBeNull();
    expect(lineAt(overLine, cornerOnLine, 6)).toBe('across');
  });
});

describe('lineAt', () => {
  const board = boardOf(
    { a: [0, 0], b: [600, 0], c: [0, 400], d: [600, 400], e: [0, 800], f: [600, 800] },
    { straight: ['a', 'b'], twin1: ['c', 'd'], twin2: ['d', 'c'], loop0: ['a', 'a'], loop1: ['a', 'a'], hub: ['b', 'e', 'f'] },
  );
  const drawn = drawnOf(board);
  const edgeOf = (id: string) => drawn.edges.find((e) => e.edge.id === id)!;
  const quadAt = (id: string, t: number): Point => {
    const { start, end } = edgeOf(id).geometry;
    const c = curveControl(edgeOf(id).geometry);
    const u = 1 - t;
    return { x: u * u * start.x + 2 * u * t * c.x + t * t * end.x, y: u * u * start.y + 2 * u * t * c.y + t * t * end.y };
  };
  const loopAt = (index: number, t: number): Point => {
    const { start, out, back, end } = loopGeometry(board.nodes.find((n) => n.id === 'a')!, index).curve;
    const u = 1 - t;
    return {
      x: u * u * u * start.x + 3 * u * u * t * out.x + 3 * u * t * t * back.x + t * t * t * end.x,
      y: u * u * u * start.y + 3 * u * u * t * out.y + 3 * u * t * t * back.y + t * t * t * end.y,
    };
  };

  test('straight line: hits on stroke and within reach, misses past reach and past ends', () => {
    const { start, end } = edgeOf('straight').geometry;
    const qx = start.x + (end.x - start.x) * 0.25;
    expect(lineAt(drawn, { x: qx, y: start.y }, 6)).toBe('straight');
    expect(lineAt(drawn, { x: qx, y: start.y + 6 }, 6)).toBe('straight');
    expect(lineAt(drawn, { x: qx, y: start.y - 6 }, 6)).toBe('straight');
    expect(lineAt(drawn, { x: qx, y: start.y + 6.1 }, 6)).toBeNull();
    expect(lineAt(drawn, { x: qx, y: start.y + 12 }, 6)).toBeNull();
    expect(lineAt(drawn, { x: start.x - 10, y: start.y }, 6)).toBeNull();
    expect(lineAt(drawn, { x: end.x + 10, y: end.y }, 6)).toBeNull();
    // Zoomed out (20%): 6 screen px is 30 world units.
    expect(lineAt(drawn, { x: qx, y: start.y + 29 }, 6 / 0.2)).toBe('straight');
    expect(lineAt(drawn, { x: qx, y: start.y + 31 }, 6 / 0.2)).toBeNull();
  });

  test('curved parallel edges: hits each curve away from midpoint, misses empty chord, picks nearer', () => {
    const p1 = quadAt('twin1', 0.25);
    const p2 = quadAt('twin2', 0.25);
    expect(lineAt(drawn, p1, 6)).toBe('twin1');
    expect(lineAt(drawn, p2, 6)).toBe('twin2');
    // Straight midpoint between c and d lies halfway between the two parallel arcs (> 6 px from both).
    const chordMid = { x: (edgeOf('twin1').geometry.start.x + edgeOf('twin1').geometry.end.x) / 2, y: 438 };
    expect(lineAt(drawn, chordMid, 6)).toBeNull();
    // With a large reach covering both curves, the nearer one wins.
    expect(lineAt(drawn, { x: p1.x, y: p1.y + 2 }, 50)).toBe('twin1');
    expect(lineAt(drawn, { x: p2.x, y: p2.y - 2 }, 50)).toBe('twin2');
  });

  test('self-link loops: hits along each cubic arc away from its label, misses outside reach', () => {
    const on0 = loopAt(0, 0.25);
    const on1 = loopAt(1, 0.75);
    expect(lineAt(drawn, on0, 6)).toBe('loop0');
    expect(lineAt(drawn, on1, 6)).toBe('loop1');
    expect(lineAt(drawn, { x: on1.x + 40, y: on1.y - 40 }, 6)).toBeNull();
  });

  test('hub spoke: hits along the spoke stroke; crossing lines pick the nearer or later-drawn', () => {
    const spoke = edgeOf('hub-1').geometry;
    const onSpoke = { x: spoke.start.x + (spoke.end.x - spoke.start.x) * 0.25, y: spoke.start.y + (spoke.end.y - spoke.start.y) * 0.25 };
    expect(lineAt(drawn, onSpoke, 6)).toBe('hub-1');
    const cross = drawnOf(boardOf({ w: [0, 200], e: [600, 200], n: [300, 0], s: [300, 400] }, { first: ['w', 'e'], second: ['n', 's'] }));
    expect(lineAt(cross, { x: 400, y: 238 }, 6)).toBe('second'); // exact crossing: later drawn wins
    expect(lineAt(cross, { x: 404, y: 238 }, 6)).toBe('first'); // 0 px from first, 4 px from second
  });

  test('line hidden beneath a card is not hit through empty space beside it, while visible parts and ends still hit', () => {
    // Line runs horizontally at y = 38 from x = 200 to x = 600; cover card sits at x = 300..500, y = 36..112 (line 2 units inside its top edge).
    const hidden = drawnOf(boardOf({ l: [0, 0], r: [600, 0], cover: [300, 36] }, { link: ['l', 'r'] }));
    // Pressed 3 units above cover's top edge (5 units from the hidden stroke): null.
    expect(lineAt(hidden, { x: 400, y: 33 }, 6)).toBeNull();
    // Pressed where the same line comes out from under cover: hit.
    expect(lineAt(hidden, { x: 298, y: 38 }, 6)).toBe('link');
    expect(lineAt(hidden, { x: 502, y: 34 }, 6)).toBe('link');
    // Pressed right beside the ends of the line (nearest point is on the card border): still hit.
    expect(lineAt(hidden, { x: 200, y: 41 }, 6)).toBe('link');
    expect(lineAt(hidden, { x: 600, y: 35 }, 6)).toBe('link');
  });
});

describe('onlyPieces', () => {
  test('keeps what is asked for, of every kind, without the lines', () => {
    const drawn = drawnOf(boardOf({ a: [0, 0], b: [600, 0] }, { link: ['a', 'b'], loop: ['a', 'a'] }));
    const kept = onlyPieces(drawn, new Set(['b', 'link', 'loop', 'gone']));
    expect([kept.nodes.map((n) => n.id), kept.labels.map((l) => l.edge.id), kept.loops.map((l) => l.loop.id), kept.edges]).toEqual([['b'], ['link'], ['loop'], []]);
    expect(kept.nodes[0]).toBe(drawn.nodes.find((n) => n.id === 'b')!); // the same object: it isn't drawn again
    expect(onlyPieces(drawn, new Set())).toEqual({ nodes: [], edges: [], labels: [], loops: [] });
  });
});

describe('shortName', () => {
  test('cuts by the room characters take, and never inside one', () => {
    expect(shortName('Short', 10)).toBe('Short');
    expect(shortName('Exactly 10', 10)).toBe('Exactly 10');
    expect(shortName('Longer than that', 10)).toBe('Longer tha…');
    expect(shortName('Longer than', 7)).toBe('Longer…');
    expect(shortName('知识图谱的笔记', 8)).toBe('知识图谱…');
    expect(shortName('😀😀😀', 4)).toBe('😀😀…');
    expect(shortName('', 4)).toBe('');
  });
});

/** A canvas that writes down what is asked of it, each entry with the styles it was drawn with. */
function recorder(width: number, height: number) {
  const log: Array<{ call: string; args: number[]; fill: string; stroke: string; width: number; dash: number[]; alpha: number }> = [];
  const state: Record<string, unknown> = { canvas: { width, height }, fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1, dash: [] };
  const ctx = new Proxy(state, {
    get: (_, name: string) =>
      name in state && name !== 'dash'
        ? state[name]
        : (...args: unknown[]) => {
            if (name === 'setLineDash') state.dash = args[0];
            log.push({ call: name, args: args as number[], fill: String(state.fillStyle), stroke: String(state.strokeStyle), width: Number(state.lineWidth), dash: state.dash as number[], alpha: Number(state.globalAlpha) });
          },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, log, of: (call: string) => log.filter((entry) => entry.call === call) };
}

describe('paintBoard', () => {
  const colours: FarColours = { surface: 'surface', line: 'line', text: 'text', relation: 'relation', accent: 'accent', font: 'font' };
  const size = { width: 800, height: 600 };
  const board = boardOf(
    { a: [0, 0], b: [600, 0], c: [0, 600], d: [600, 600] },
    { link: ['a', 'b'], twin: ['a', 'b'], twin2: ['b', 'a'], slant: ['a', 'd'], slant2: ['a', 'd'], loop: ['c', 'c'], hub: ['b', 'c', 'd'] },
  );
  const paint = (k: number, { active = '', ratio = 1, of = board, x = 0, y = 0 } = {}) => {
    const record = recorder(size.width * ratio, size.height * ratio);
    paintBoard(record.ctx, drawnOf(of), { x, y, k }, size, ratio, colours, (id) => id === active);
    return record;
  };
  const box = ({ x, y, w, h }: BoardNode) => [x, y, w, h];
  type Log = ReturnType<typeof paint>['log'];
  /** Is this entry a line of the board: a curve, or a straight one (not the side of an arrowhead)? */
  const isLine = (log: Log, i: number) =>
    log[i].call === 'quadraticCurveTo' || (log[i].call === 'lineTo' && log[i - 1].call === 'moveTo' && log[i + 1].call !== 'lineTo');
  const lines = (log: Log) => log.flatMap((entry, i) => (isLine(log, i) ? [{ i, points: [...log[i - 1].args, ...entry.args] as number[] }] : []));
  /** The cards and hubs of a board without names: a rectangle in the border's colour, and one of the surface in it. */
  const cardsOf = (log: Log) =>
    log.flatMap((inner, i) => {
      if (inner.call !== 'fillRect' || inner.fill !== 'surface') return [];
      const outer = log[i - 1];
      const [[ox, oy, ow, oh], [ix, iy, iw, ih]] = [outer.args as number[], inner.args as number[]];
      return [{ i: i - 1, box: [(ox + ix) / 2, (oy + iy) / 2, (ow + iw) / 2, (oh + ih) / 2].map((n) => +n.toFixed(6)), border: ix - ox, colour: outer.fill, alphas: [outer.alpha, inner.alpha] }];
    });

  test('clears the whole canvas, then puts the board where the elements would be, on any screen', () => {
    const { log } = paint(0.1, { ratio: 1.5, x: 40, y: -20 });
    expect(log.slice(0, 3).map(({ call, args }) => [call, args])).toEqual([
      ['setTransform', [1, 0, 0, 1, 0, 0]],
      ['clearRect', [0, 0, 1200, 900]],
      ['setTransform', [1.5 * 0.1, 0, 0, 1.5 * 0.1, 60, -30]],
    ]);
  });

  test('every card and hub, each line, and each loop once, in the order the page has them', () => {
    for (const k of [0.05, 0.3]) {
      const { of, log } = paint(k);
      const boxes = k < NAMES_ZOOM ? cardsOf(log).map((card) => card.box) : of('roundRect').map((e) => e.args.slice(0, 4));
      expect(boxes).toEqual(board.nodes.map(box));
      expect(lines(log)).toHaveLength(board.edges.length);
      expect(of('bezierCurveTo')).toHaveLength(1);
      // Cards cover the lines, never the other way round.
      expect(lines(log).at(-1)!.i).toBeLessThan(log.findIndex((e) => e.call === 'fillRect' || e.call === 'roundRect'));
    }
  });

  test('a line runs where its element does: from border to border, by its bend', () => {
    const drawn = drawnOf(board);
    const { log } = paint(0.05);
    const paths = drawn.edges.map(({ geometry }) => geometry.path.match(/-?[\d.]+(e-?\d+)?/g)!.map(Number));
    for (const path of paths) {
      const same = lines(log).find(({ points }) => points.length === path.length && points.every((n, i) => Math.abs(n - path[i]) < 0.001));
      expect([path, !!same]).toEqual([path, true]);
    }
    expect(paths.some((path) => path.length === 6)).toBe(true); // a bent one was among them
  });

  test('more lines than one stroke takes: none is lost', () => {
    const many = boardOf({ a: [0, 0], b: [600, 0] }, Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`l${i}`, ['a', 'b']])));
    const { log } = paint(0.05, { of: many });
    // A line counts once it is followed by a stroke, before the next path begins.
    let [open, stroked] = [0, 0];
    for (const [i, { call }] of log.entries()) {
      if (isLine(log, i)) open++;
      else if (call === 'stroke') [stroked, open] = [stroked + open, 0];
      else if (call === 'beginPath') open = 0;
    }
    expect(stroked).toBe(200);
  });

  test('names, arrowheads, dashes and dots only where they can be seen', () => {
    const near = paint(NAMES_ZOOM);
    expect(near.of('fillText').map((e) => String(e.args[0])).sort()).toEqual(['a', 'b', 'c', 'd', 'hub']);
    expect(near.of('closePath')).toHaveLength(5); // the five links; a spoke has no arrow
    expect(near.of('arc')).toHaveLength(board.edges.length + 1);
    expect(near.of('stroke').some((e) => e.dash.length > 0)).toBe(true);
    const far = paint(NAMES_ZOOM - 0.01);
    for (const call of ['fillText', 'closePath', 'arc', 'roundRect']) expect(far.of(call)).toHaveLength(0);
    expect(far.of('stroke').some((e) => e.dash.length > 0)).toBe(false);
  });

  test('nothing gets thinner than can be seen, however far out', () => {
    for (const k of [MIN_ZOOM, 0.05, 0.1, 0.3]) for (const { width } of paint(k, { active: 'a' }).of('stroke')) expect(width * k).toBeGreaterThanOrEqual(0.44);
    for (const k of [MIN_ZOOM, 0.05, 0.1]) for (const { border } of cardsOf(paint(k).log)) expect(border * k).toBeGreaterThanOrEqual(0.75 - 1e-9);
    for (const { width } of paint(MIN_ZOOM).of('stroke')) expect(width * MIN_ZOOM).toBeGreaterThanOrEqual(0.6 - 1e-9);
  });

  test('the selected card or relation has the accent colour, and nothing else does', () => {
    const accents = (active: string) => paint(0.05, { active }).of('stroke').filter((e) => e.stroke === 'accent');
    // A stroke with no lines in it is asked for too, for the selected relation's: it draws nothing.
    const none = accents('').length;
    expect(accents('a')).toHaveLength(none);
    expect(cardsOf(paint(0.05, { active: 'a' }).log).map((card) => card.colour === 'accent')).toEqual(board.nodes.map((node) => node.id === 'a'));
    expect(cardsOf(paint(0.05).log).some((card) => card.colour === 'accent')).toBe(false);
    const link = paint(0.05, { active: 'link' });
    const index = link.log.findIndex((e) => e.call === 'stroke' && e.stroke === 'accent');
    expect(isLine(link.log, index - 1)).toBe(true);
    expect(accents('loop')).toHaveLength(none + 1);
  });

  test('faint lines never leave the cards faint', () => {
    const { log } = paint(0.05);
    expect(cardsOf(log)).toHaveLength(board.nodes.length);
    expect(cardsOf(log).flatMap((card) => card.alphas).every((alpha) => alpha === 1)).toBe(true);
  });

  test('cards past the view aren’t painted; one half in it is', () => {
    const wide = boardOf({ in: [100, 100], half: [-100, 0], past: [9000, 0], above: [0, -500] });
    expect(paint(0.3, { of: wide }).of('fillText').map((e) => String(e.args[0]))).toEqual(['in', 'half']);
  });

  test('lines, arrowheads, dots and loops past the view aren’t painted; a line across it is', () => {
    const spread = boardOf(
      { west: [-5000, 200], east: [9000, 200], a: [100, 100], b: [500, 100], up: [100, -9000], up2: [900, -9000] },
      { across: ['west', 'east'], near: ['a', 'b'], out: ['up', 'up2'], self: ['up', 'up'] },
    );
    const { of, log } = paint(0.3, { of: spread });
    expect(lines(log)).toHaveLength(2);
    expect(of('closePath')).toHaveLength(1); // the tip of the one across is past the view
    expect(of('bezierCurveTo')).toHaveLength(0);
    expect(of('arc').every(({ args }) => (args[1] as number) > -100)).toBe(true);
  });

  test('many arrowheads: none is lost, and never all in one path, which is slow', () => {
    const many = boardOf({ a: [0, 0], b: [600, 0] }, Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`l${i}`, ['a', 'b']])));
    const { log } = paint(0.2, { of: many });
    let [open, most, filled] = [0, 0, 0];
    for (const { call } of log) {
      if (call === 'closePath') open++;
      else if (call === 'fill') [filled, most, open] = [filled + open, Math.max(most, open), 0];
      else if (call === 'beginPath') open = 0;
    }
    expect(filled).toBeGreaterThan(100);
    expect(filled).toBe(lines(log).filter(({ points }) => points.at(-1)! > -100).length);
    expect(most).toBeLessThanOrEqual(64);
  });

  test('a name is kept inside its card', () => {
    const long = boardOf({ ['x'.repeat(300)]: [0, 0] });
    const [{ args }] = paint(0.3, { of: long }).of('fillText') as unknown as Array<{ args: [string, number, number, number] }>;
    expect(args[0].length).toBeLessThan(30);
    const at: Point = { x: args[1], y: args[2] };
    expect([at.x + args[3] <= 200, at.y < 76]).toEqual([true, true]);
  });
});
