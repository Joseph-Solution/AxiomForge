import { describe, expect, test } from 'bun:test';
import { SwitchIntent } from '../src/ui/switchIntent';

describe('a requested switch of the center', () => {
  test('stands until another is asked for: only the last one counts', () => {
    const intent = new SwitchIntent();
    const first = intent.ask();
    expect(first()).toBe(true);
    const second = intent.ask();
    expect(first()).toBe(false);
    expect(second()).toBe(true);
  });

  test('gives way to typing in the center after it, not before it', () => {
    const intent = new SwitchIntent();
    intent.typed();
    const asked = intent.ask();
    expect(asked()).toBe(true);
    intent.typed();
    expect(asked()).toBe(false);
  });

  test('to the editor gives way to typing in the Inspector in the note it opens', () => {
    const intent = new SwitchIntent();
    intent.typedInInspector('a');
    const asked = intent.ask('a');
    expect(asked()).toBe(true);
    intent.typedInInspector('a');
    expect(asked()).toBe(false);
    expect(intent.stillOpening('a')).toBe(false);
  });

  test('keeps standing for typing in the Inspector in another note, or when it opens none', () => {
    const intent = new SwitchIntent();
    const toEditor = intent.ask('a');
    intent.typedInInspector('b');
    expect(toEditor()).toBe(true);
    const toBoard = intent.ask();
    intent.typedInInspector('a');
    expect(toBoard()).toBe(true);
  });

  test('to open a note survives typing in the center, not a newer request', () => {
    const intent = new SwitchIntent();
    intent.ask('a');
    intent.typed();
    expect(intent.stillOpening('a')).toBe(true);
    intent.ask();
    expect(intent.stillOpening('a')).toBe(false);
  });
});
