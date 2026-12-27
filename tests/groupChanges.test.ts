// What a gesture on several cards writes (src/canvas/groupChanges.ts).

import { describe, expect, test } from 'bun:test';
import { dropped, moveChanges, shifted } from '../src/canvas/groupChanges';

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
