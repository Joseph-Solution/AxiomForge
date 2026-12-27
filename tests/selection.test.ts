import { describe, expect, test } from 'bun:test';
import { NO_GROUP, boxed, groupOnBoard, outlinedIds, selectsAll, toggled, togglesGroup, touched } from '../src/canvas/selection';

const ids = (group: ReadonlySet<string>) => [...group].sort();

describe('selecting several cards', () => {
  test('Shift, and Ctrl or on Apple ⌘, add and take out', () => {
    const held = (keys: Partial<Record<'shiftKey' | 'ctrlKey' | 'metaKey', boolean>>) => ({ shiftKey: false, ctrlKey: false, metaKey: false, ...keys });
    expect(togglesGroup(held({}), 'Ctrl')).toBe(false);
    expect(togglesGroup(held({ shiftKey: true }), 'Ctrl')).toBe(true);
    expect(togglesGroup(held({ ctrlKey: true }), 'Ctrl')).toBe(true);
    expect(togglesGroup(held({ metaKey: true }), 'Ctrl')).toBe(false);
    expect(togglesGroup(held({ metaKey: true }), '⌘')).toBe(true);
    // Ctrl+click is the right button there.
    expect(togglesGroup(held({ ctrlKey: true }), '⌘')).toBe(false);
  });

  test('a group starts with the selected card, and takes more', () => {
    const two = toggled(NO_GROUP, 'b', 'a');
    expect([ids(two.ids), two.select]).toEqual([['a', 'b'], undefined]);
    const three = toggled(two.ids, 'c', 'a');
    expect([ids(three.ids), three.select]).toEqual([['a', 'b', 'c'], undefined]);
  });

  test('the selected card is no part of a group that was made without it', () => {
    expect(ids(toggled(new Set(['b', 'c']), 'd', 'a').ids)).toEqual(['b', 'c', 'd']);
  });

  test('one card left ends the group and is to be selected', () => {
    const back = toggled(new Set(['a', 'b']), 'b', 'a');
    expect([ids(back.ids), back.select]).toEqual([[], 'a']);
    const first = toggled(NO_GROUP, 'b', null);
    expect([ids(first.ids), first.select]).toEqual([[], 'b']);
  });

  test('none left ends the group, and nothing is selected for it', () => {
    const none = toggled(NO_GROUP, 'a', 'a');
    expect([ids(none.ids), none.select]).toEqual([[], undefined]);
  });

  test('a card off the board drops out, and counts again when it is back', () => {
    const group = new Set(['a', 'b', 'c']);
    expect(groupOnBoard(group, new Set(['a', 'b', 'c', 'd']))).toBe(group);
    expect(ids(groupOnBoard(group, new Set(['a', 'c'])))).toEqual(['a', 'c']);
    expect(groupOnBoard(group, new Set(['a', 'd']))).toBe(NO_GROUP);
    expect(ids(group)).toEqual(['a', 'b', 'c']);
  });

  test('a group is what is outlined, instead of the selection', () => {
    expect(ids(outlinedIds(NO_GROUP, 'a', 'r'))).toEqual(['a', 'r']);
    expect(ids(outlinedIds(NO_GROUP, undefined, null))).toEqual([]);
    expect(ids(outlinedIds(new Set(['b', 'c']), 'a', 'r'))).toEqual(['b', 'c']);
  });
});

describe('a box, and Ctrl+A', () => {
  const card = (id: string, x: number, y: number, placed = true) => ({ id, x, y, w: 200, h: 76, placed });
  const nodes = [card('a', 0, 0), card('b', 300, 0), card('auto', 0, 0, false)];

  test('a box takes what it touches, drawn from any corner, and no automatic hub', () => {
    expect(touched(nodes, { x: -10, y: -10 }, { x: 10, y: 10 })).toEqual(['a']);
    // The far edges count too, and the second corner may be above and left of the first.
    expect(touched(nodes, { x: 300, y: 90 }, { x: 200, y: 76 })).toEqual(['a', 'b']);
    expect(touched(nodes, { x: 201, y: -10 }, { x: 299, y: 100 })).toEqual([]);
    expect(touched(nodes, { x: 0, y: 77 }, { x: 500, y: 100 })).toEqual([]);
    expect(touched(nodes, { x: -Infinity, y: -Infinity }, { x: Infinity, y: Infinity })).toEqual(['a', 'b']);
  });

  const result = (made: ReturnType<typeof boxed>) => made && [ids(made.ids), made.select];

  test('two or more are the group, one is selected in the ordinary way, none ends the group', () => {
    const group = new Set(['x', 'y']);
    expect(result(boxed(group, ['a', 'b'], false, 'x'))).toEqual([['a', 'b'], undefined]);
    expect(result(boxed(group, ['a'], false, 'x'))).toEqual([[], 'a']);
    expect(result(boxed(group, [], false, 'x'))).toEqual([[], undefined]);
  });

  test('with Shift or Ctrl they are added to the group, or with none to the selected card', () => {
    expect(result(boxed(new Set(['x', 'y']), ['a'], true, 'z'))).toEqual([['a', 'x', 'y'], undefined]);
    expect(result(boxed(NO_GROUP, ['a'], true, 'z'))).toEqual([['a', 'z'], undefined]);
    expect(result(boxed(NO_GROUP, ['a'], true, null))).toEqual([[], 'a']);
    expect(result(boxed(NO_GROUP, ['a'], true, 'a'))).toEqual([[], 'a']);
    // Nothing touched changes nothing.
    expect(boxed(new Set(['x', 'y']), [], true, 'z')).toBeNull();
  });

  test('Ctrl+A or ⌘+A, on any keyboard layout, and no other key', () => {
    const key = (keys: object) => ({ key: 'a', code: 'KeyA', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...keys });
    expect(selectsAll(key({ ctrlKey: true }))).toBe(true);
    expect(selectsAll(key({ metaKey: true }))).toBe(true);
    expect(selectsAll(key({ ctrlKey: true, key: 'ф' }))).toBe(true);
    for (const other of [{}, { ctrlKey: true, altKey: true }, { ctrlKey: true, shiftKey: true }, { ctrlKey: true, isComposing: true }, { ctrlKey: true, key: 'q', code: 'KeyA' }]) {
      expect(selectsAll(key(other))).toBe(false);
    }
  });
});
