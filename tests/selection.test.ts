import { describe, expect, test } from 'bun:test';
import { NO_GROUP, groupOnBoard, outlinedIds, toggled, togglesGroup } from '../src/canvas/selection';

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
