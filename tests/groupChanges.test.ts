// What a gesture on several cards writes (src/canvas/groupChanges.ts).

import { describe, expect, test } from 'bun:test';
import { moveChanges, shifted } from '../src/canvas/groupChanges';

const places = new Map([
  ['a', { x: 10, y: 20 }],
  ['same place', { x: 10, y: 20 }],
  ['hub', { x: 100.5, y: 0.25 }],
]);

describe('moving several cards', () => {
  test('the shift is what is rounded, so the cards keep their places to each other', () => {
    const to = shifted(places, { x: 5, y: -30 }, Math.round);
    expect([...to.values()]).toEqual([{ x: 15, y: -10 }, { x: 15, y: -10 }, { x: 106, y: -30 }]);
    expect(shifted(places, { x: 0.4, y: 0 }).get('a')).toEqual({ x: 10.4, y: 20 });
  });

  test('one write names only the place, keeps size and style, and adds only an N-ary hub', () => {
    const stored = { viewId: 'v', entityId: 'a', x: 10, y: 20, width: 300, styleJson: '{"c":1}' };
    const nodes = [{ id: 'a', hideOnRemove: false }, { id: 'hub', hideOnRemove: true }];
    expect(moveChanges('v', nodes, shifted(places, { x: 1, y: 1 }, Math.round), [stored])).toEqual([
      { entityId: 'a', only: ['at'], adds: false, placement: { viewId: 'v', entityId: 'a', x: 11, y: 21, width: 300, height: undefined, styleJson: '{"c":1}' } },
      { entityId: 'hub', only: ['at'], adds: true, placement: { viewId: 'v', entityId: 'hub', x: 102, y: 1, width: undefined, height: undefined, styleJson: '{}' } },
    ]);
  });
});
