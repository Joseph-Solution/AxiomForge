// What a gesture on several cards writes (src/canvas/groupChanges.ts).

import { describe, expect, test } from 'bun:test';
import { dropped, moveChanges, removeChanges, shifted } from '../src/canvas/groupChanges';

const places = new Map([
  ['a', { x: 10, y: 20 }],
  ['same place', { x: 10, y: 20 }],
  ['hub', { x: 100.5, y: 0.25 }],
]);

describe('moving several cards', () => {
  test('the card in hand lands on a whole number as one card does, and the rest go as far, unrounded', () => {
    const far = new Map([['held', { x: -6229.75, y: 0 }], ['other', { x: -5969.25, y: 0.5 }]]);
    expect([...dropped(far, 'held', { x: 1.44, y: 0 }).values()]).toEqual([{ x: -6228, y: 0 }, { x: -5967.5, y: 0.5 }]);
    expect(dropped(far, 'held', { x: 5, y: -30 }).get('other')).toEqual({ x: -5964.5, y: -29.5 });
  });

  test('one write names only the place, keeps size and style, and adds only an N-ary hub', () => {
    const stored = { viewId: 'v', entityId: 'a', x: 10, y: 20, width: 300, styleJson: '{"c":1}' };
    const nodes = [{ id: 'a', hideOnRemove: false }, { id: 'hub', hideOnRemove: true }];
    expect(moveChanges('v', nodes, shifted(places, { x: 1, y: 1 }), [stored])).toEqual([
      { entityId: 'a', only: ['at'], adds: false, placement: { viewId: 'v', entityId: 'a', x: 11, y: 21, width: 300, height: undefined, styleJson: '{"c":1}' } },
      { entityId: 'hub', only: ['at'], adds: true, placement: { viewId: 'v', entityId: 'hub', x: 101.5, y: 1.25, width: undefined, height: undefined, styleJson: '{}' } },
    ]);
  });
});

describe('taking several cards off', () => {
  const node = (id: string, hideOnRemove = false, x = 0, y = 0) => ({ id, x, y, hideOnRemove });
  const stored = (entityId: string, styleJson = '{}') => ({ viewId: 'v', entityId, x: 1, y: 2, width: 300, styleJson });

  test('each gets what its own × does: off the board, or hidden for an N-ary hub, placed or automatic', () => {
    // A link shown as a hub card has two slots: its × takes its placement away, so it is no N-ary hub here.
    const nodes = [node('a'), node('link'), node('placed hub', true, 5.6, 6.4), node('automatic hub', true, 100.5, -3.4)];
    const changes = removeChanges('v', nodes, [stored('a'), stored('link'), stored('placed hub', '{"c":1}'), stored('not asked')]);
    expect(changes).toStrictEqual([
      { entityId: 'a', placement: null },
      { entityId: 'link', placement: null },
      { entityId: 'placed hub', only: ['style'], adds: true, placement: { viewId: 'v', entityId: 'placed hub', x: 6, y: 6, width: 300, height: undefined, styleJson: '{"c":1,"hidden":true}' } },
      { entityId: 'automatic hub', only: ['style'], adds: true, placement: { viewId: 'v', entityId: 'automatic hub', x: 101, y: -3, width: undefined, height: undefined, styleJson: '{"hidden":true}' } },
    ]);
  });

  test('a card with no placement to take away is left out', () => {
    expect(removeChanges('v', [node('none stored'), node('a')], [stored('a')])).toEqual([{ entityId: 'a', placement: null }]);
  });

  test('the stored placements are read once each: the work grows with the number of cards, not with its square', () => {
    let reads = 0;
    const ids = Array.from({ length: 1000 }, (_, i) => `c${i}`);
    const placements = ids.map((id) => ({
      ...stored(id),
      get entityId() {
        reads++;
        return id;
      },
    }));
    expect(removeChanges('v', ids.map((id) => node(id)), placements)).toHaveLength(1000);
    expect(reads).toBeLessThanOrEqual(1000);
  });
});