// A card made larger or smaller (docs/architecture/canvas.md#a-cards-size).

import { describe, expect, test } from 'bun:test';
import { buildBoard, nodeSize, resized, snippetLines } from '../src/canvas/board';
import { placementAt, showOnBoard } from '../src/canvas/boardData';
import { nodeMenu } from '../src/canvas/boardMenu';
import { sizeChange } from '../src/canvas/groupChanges';
import { dataLoaded, hold, shownSizes, writeFailed, writeLanded, type Pending } from '../src/canvas/pending';
import type { ViewPlacement } from '../src/core/types';
import type { BoardEntity } from '../src/store/interface';

const entity: BoardEntity = { id: 'a', kind: 'note', title: 'a', linkOrigin: null, updatedAt: 1, deletedAt: null, plainText: '' };
const placement = (size: object = {}): ViewPlacement => ({ viewId: 'v', entityId: 'a', x: 10, y: 20, styleJson: '{}', ...size });
const built = (p: ViewPlacement) => buildBoard({ placements: [p], entities: new Map([['a', entity]]), relations: [] });

describe('the size of a card', () => {
  test('is the stored one within the range, else the default, and the stored one is left alone', () => {
    const of = (width: unknown, height: unknown) => nodeSize(false, { width, height } as ViewPlacement);
    expect(nodeSize(false)).toEqual({ w: 200, h: 76 });
    expect(of(null, null)).toEqual({ w: 200, h: 76 });
    expect(of(300, 150)).toEqual({ w: 300, h: 150 });
    expect(of(120, 44)).toEqual({ w: 120, h: 44 });
    expect(of(600, 480)).toEqual({ w: 600, h: 480 });
    expect(of(5, -10)).toEqual({ w: 120, h: 44 });
    expect(of(9999, Infinity)).toEqual({ w: 600, h: 480 });
    expect(of(NaN, 'tall')).toEqual({ w: 200, h: 76 });
    expect(of(300, null)).toEqual({ w: 300, h: 76 });
    expect(nodeSize(true, { width: 9999 })).toEqual({ w: 9999, h: 44 }); // a hub is as it was

    const stored = placement({ width: 9999, height: -1 });
    expect(built(stored).nodes[0]).toMatchObject({ w: 600, h: 44, sized: true });
    expect(stored).toMatchObject({ width: 9999, height: -1 });
    expect(built(placement()).nodes[0].sized).toBeUndefined();
  });

  test('centres a drop and a Show by the size it is drawn at', () => {
    const stored = placement({ width: 9999, height: 9999 });
    expect(placementAt('v', entity, { x: 1000, y: 1000 }, stored)).toMatchObject({ x: 700, y: 760, width: 9999, height: 9999 });
    const hidden = { ...stored, styleJson: '{"hidden":true}' };
    const shown = showOnBoard('v', { id: 'a', kind: 'note', name: 'a' }, { placements: [hidden] }, { nodes: [], edges: [], loops: [] }, { x: 0, y: 0 });
    expect(shown.at).toEqual({ x: 310, y: 260 });
  });

  test('follows the handle in whole numbers, between the limits', () => {
    expect(resized({ w: 200, h: 76 }, { x: 10.4, y: 20.6 })).toEqual({ w: 210, h: 97 });
    expect(resized({ w: 200, h: 76 }, { x: -500, y: -500 })).toEqual({ w: 120, h: 44 });
    expect(resized({ w: 200, h: 76 }, { x: 5000, y: 5000 })).toEqual({ w: 600, h: 480 });
    expect(resized({ w: 200, h: 76 }, { x: 0, y: 0 })).toEqual({ w: 200, h: 76 });
  });

  test('has room for whole lines of text only', () => {
    // 40 px of border, padding, title and gap, then 17 px a line.
    expect([44, 56, 57, 73, 74, 76, 108, 200, 480].map((h) => snippetLines(h))).toEqual([0, 0, 1, 1, 2, 2, 4, 9, 25]);
  });

  test('counts with the size of the text', () => {
    // At 26 px the title is 32.5 px and a line 27.625 px.
    expect([76, 80, 81, 108, 160, 480].map((h) => snippetLines(h, 26))).toEqual([0, 0, 1, 2, 3, 15]);
  });

  test('is written alone, and an empty one takes it away', () => {
    const before = placement({ width: 300, height: 100, styleJson: '{"k":1}' });
    expect(sizeChange('v', { id: 'a', x: 10, y: 20 }, { width: 320, height: 90 }, [before])).toEqual({ entityId: 'a', only: ['size'], placement: { ...before, width: 320, height: 90 } });
    const taken = sizeChange('v', { id: 'a', x: 10, y: 20 }, {}, [before]);
    expect(taken.placement).toMatchObject({ width: undefined, height: undefined });
    expect(taken.only).toEqual(['size']);
    expect(taken.adds).toBeUndefined(); // a card gone from the board is not put back
  });

  test('is shown from the write until the data has it, and the drag over that', () => {
    const [first, second] = [{}, {}];
    let pending: Pending = hold(new Map(), 'a', 'size', { width: 300, height: 100 }, first);
    pending = hold(pending, 'a', 'at', { x: 1, y: 2 }, second); // a move of the same card stands beside it
    expect([...shownSizes(pending, null)]).toEqual([['a', { width: 300, height: 100 }]]);
    expect([...shownSizes(pending, { id: 'a', places: new Map(), size: { w: 130, h: 50 } })]).toEqual([['a', { width: 130, height: 50 }]]);
    expect(shownSizes(writeFailed(pending, first), null).size).toBe(0);
    expect(writeFailed(pending, first).get('a')?.at).toBeDefined();
    expect(shownSizes(dataLoaded(writeLanded(pending, first)), null).size).toBe(0);
    expect(shownSizes(dataLoaded(writeLanded(pending, second)), null).size).toBe(1);
  });

  test('is "Default size" in the menu of a card with a size of its own, and no other', () => {
    const labels = (size: object) => nodeMenu(built(placement(size)).nodes[0]).map((item) => item.label);
    expect(labels({ width: 300, height: 100 })).toEqual(['Open', 'Show in the Inspector', 'Link to…', 'Default size', 'Remove from the board', 'Delete the note']);
    expect(labels({})).not.toContain('Default size');
  });
});
