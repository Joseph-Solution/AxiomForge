// The pure parts of dragging a card's link handle.

import { expect, test } from 'bun:test';
import { isDrag, linkStart } from '../src/canvas/linkDrag';

test('a press is a drag from 4 pixels on, in any direction', () => {
  expect(isDrag(0, 0)).toBe(false);
  expect(isDrag(3, 2)).toBe(false);
  expect(isDrag(4, 0)).toBe(true);
  expect(isDrag(0, -4)).toBe(true);
  expect(isDrag(-3, 3)).toBe(true);
});

test('the line begins in the middle of the bottom edge', () => {
  expect(linkStart({ x: -20, y: 10, w: 120, h: 44 })).toEqual({ x: 40, y: 54 });
});
