import { describe, expect, test } from 'bun:test';
import { waitingFit } from '../src/canvas/waitingFit';

/** A waiting Fit, and what it has framed. */
function setUp() {
  const framed: string[][] = [];
  const wait = waitingFit<string[]>();
  const frame = (nodes: string[]) => void framed.push(nodes);
  const fit = {
    press: (nodes: string[] | undefined) => wait.press(nodes, frame),
    arrived: (nodes: string[]) => wait.arrived(nodes, frame),
    cancel: wait.cancel,
  };
  return { framed, fit };
}

describe('Fit and a board still loading', () => {
  test('with the cards there it frames them at once, an empty board too', () => {
    const { framed, fit } = setUp();
    fit.press(['a']);
    fit.press([]);
    expect(framed).toEqual([['a'], []]);
  });

  test('before they are there it frames nothing, then them, once', () => {
    const { framed, fit } = setUp();
    fit.press(undefined);
    fit.press(undefined);
    expect(framed).toEqual([]);
    fit.arrived(['a']);
    fit.arrived(['a', 'b']); // a later reload of the board
    expect(framed).toEqual([['a']]);
  });

  test('a move since wins', () => {
    const { framed, fit } = setUp();
    fit.press(undefined);
    fit.cancel();
    fit.arrived(['a']);
    expect(framed).toEqual([]);
  });

  test('cards arriving with no Fit pressed move nothing', () => {
    const { framed, fit } = setUp();
    fit.arrived(['a']);
    expect(framed).toEqual([]);
  });
});
