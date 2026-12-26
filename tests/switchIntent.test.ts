import { describe, expect, test } from 'bun:test';
import { SwitchIntent } from '../src/ui/switchIntent';

describe('a requested switch of the view', () => {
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

  test('gives way to typing in the Inspector, whatever it is in', () => {
    const intent = new SwitchIntent();
    const asked = intent.ask();
    intent.typedInInspector('a');
    expect(asked()).toBe(false);
  });
});

describe('a request to open an entity', () => {
  test('goes ahead with typing in the center, or in the Inspector in another one', () => {
    const intent = new SwitchIntent();
    const asked = intent.ask('a');
    intent.typed();
    intent.typedInInspector('b');
    expect(asked()).toBe(true);
  });

  test('gives way to typing in that one in the Inspector', () => {
    const intent = new SwitchIntent();
    const asked = intent.ask('a');
    intent.typedInInspector('a');
    expect(asked()).toBe(false);
  });

  test('is replaced by a newer one to the same entity, or by a switch of the view', () => {
    const intent = new SwitchIntent();
    const first = intent.ask('a');
    const second = intent.ask('a');
    expect(first()).toBe(false);
    expect(second()).toBe(true);
    const view = intent.ask();
    expect(second()).toBe(false);
    expect(view()).toBe(true);
  });
});
