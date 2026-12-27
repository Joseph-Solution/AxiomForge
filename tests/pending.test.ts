import { describe, expect, test } from 'bun:test';
import { dataLoaded, hold, holdAll, shownPlaces, writeFailed, writeLanded, type Pending } from '../src/canvas/pending';

const none: Pending = new Map();
const one = { x: 1, y: 1 };
const two = { x: 2, y: 2 };
const shown = (pending: Pending, id = 'card') => shownPlaces(pending, null).get(id);

describe('what a board shows before it is loaded', () => {
  const first = {};
  const second = {};
  const both = hold(hold(none, 'card', 'at', one, first), 'card', 'at', two, second);

  test('a later write shows over an earlier one, whose failure leaves it', () => {
    expect(shown(both)).toEqual(two);
    expect(writeFailed(both, first)).toBe(both);
  });

  test('a later write that fails leaves the stored place, not the earlier value', () => {
    expect(shown(writeFailed(writeLanded(both, first), second))).toBeUndefined();
  });

  test('both land in order: each is kept until data loaded after it landed', () => {
    const afterFirst = dataLoaded(writeLanded(both, first));
    expect(shown(afterFirst)).toEqual(two);
    const landed = writeLanded(afterFirst, second);
    expect(shown(landed)).toEqual(two);
    expect(dataLoaded(landed).size).toBe(0);
  });

  test('data loaded between a write and its landing drops nothing, whatever it says', () => {
    const pending = hold(none, 'card', 'at', one, first);
    expect(dataLoaded(pending)).toBe(pending);
    expect(dataLoaded(writeLanded(pending, first)).size).toBe(0);
  });

  test('each part goes with its own write', () => {
    const parts = hold(hold(none, 'card', 'at', one, first), 'card', 'size', { width: 300 }, second);
    expect(shown(writeFailed(parts, second))).toEqual(one);
    const moveFailed = writeFailed(parts, first);
    expect(shown(moveFailed)).toBeUndefined();
    expect(moveFailed.get('card')?.size?.value).toEqual({ width: 300 });
  });

  test('a card hidden after a failed move keeps only what hiding set', () => {
    const hidden = hold(writeFailed(hold(none, 'card', 'at', one, first), first), 'card', 'style', '{"hidden":true}', second);
    expect(shown(hidden)).toBeUndefined();
    expect(Object.keys(hidden.get('card')!)).toEqual(['style']);
  });

  test('a drag shows over a pending move, and calling it off leaves that move', () => {
    const pending = hold(none, 'card', 'at', one, first);
    expect(shownPlaces(pending, { id: 'card', places: new Map([['card', two]]) }).get('card')).toEqual(two);
    expect(shown(pending)).toEqual(one);
    // The move failing during the drag: the drag still shows, and calling it off gives the stored place.
    const failed = writeFailed(pending, first);
    expect(shownPlaces(failed, { id: 'card', places: new Map([['card', two]]) }).get('card')).toEqual(two);
    expect(shown(failed)).toBeUndefined();
  });

  test('one write holds many cards: each shows its place, a drag of several shows over them, and they go together', () => {
    const before = hold(none, 'b', 'size', { width: 300 }, first);
    const held = holdAll(before, 'at', new Map([['a', one], ['b', two]]), second);
    expect([...shownPlaces(held, null)]).toEqual([['b', two], ['a', one]]);
    expect(held.get('b')?.size?.value).toEqual({ width: 300 });
    expect(before.get('a')).toBeUndefined();
    expect([...shownPlaces(held, { id: 'a', places: new Map([['a', two], ['c', one]]) }).values()]).toEqual([two, two, one]);
    expect([...shownPlaces(writeFailed(held, second), null)]).toEqual([]);
    expect(dataLoaded(writeLanded(held, second)).has('a')).toBe(false);
  });

  test('a removal asked for is held until it fails, or data loaded after it landed, and draws nothing', () => {
    const asked = holdAll(none, 'removed', [['card', true]], first);
    expect(asked.get('card')?.removed).toBeDefined();
    expect(shownPlaces(asked, null).size).toBe(0);
    expect(dataLoaded(asked)).toBe(asked);
    expect(writeFailed(asked, first).size).toBe(0);
    expect(dataLoaded(writeLanded(asked, first)).size).toBe(0);
  });

  test('other cards are left alone', () => {
    const pending = hold(hold(none, 'card', 'at', one, first), 'other', 'at', two, second);
    const landed = dataLoaded(writeLanded(pending, first));
    expect([...shownPlaces(landed, null)]).toEqual([['other', two]]);
  });
});
