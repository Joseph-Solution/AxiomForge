// The pure parts of dragging a card's link handle.

import { describe, expect, test } from 'bun:test';
import { isDrag, linkStart, linkTarget } from '../src/canvas/linkDrag';

const card = (id: string, x: number, y: number, shape: 'card' | 'hub' = 'card', w = 200, h = 76) => ({ id, shape, x, y, w, h });

describe('which card a point means', () => {
  const nodes = [card('a', 0, 0), card('b', 300, 0), card('under', 0, 200), card('over', 50, 220), card('hub', 320, 20, 'hub', 160, 44)];
  const at = (x: number, y: number, source = 'a') => linkTarget(nodes, source, { x, y })?.id ?? null;

  test('another note card under it, edges included', () => {
    expect(at(10, 10, 'b')).toBe('a');
    expect(at(300, 0)).toBe('b');
    expect(at(500, 76)).toBe('b');
    expect(at(501, 76)).toBeNull();
  });

  test('of two on top of each other, the one drawn last', () => {
    expect(at(60, 230)).toBe('over');
    expect(at(10, 210)).toBe('under');
  });

  test('not the card itself, the empty board, or a hub, even one that lies over a card', () => {
    expect(at(10, 10)).toBeNull();
    expect(at(1000, 1000)).toBeNull();
    expect(at(330, 30)).toBeNull();
  });

  test('not a card under its own card, where that lies on top', () => {
    expect(at(60, 230, 'over')).toBeNull();
  });
});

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
