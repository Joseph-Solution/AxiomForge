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

describe('quick requests for several entities', () => {
  test('the newest wins, whether it selects or opens', () => {
    const intent = new SwitchIntent();
    const first = intent.select('a');
    const second = intent.select('b');
    expect(first()).toBe(false);
    const opened = intent.ask('a');
    expect(second()).toBe(false);
    const third = intent.select('b');
    expect(opened()).toBe(false);
    expect(third()).toBe(true);
    // A new one has no id yet.
    const created = intent.ask('');
    expect(third()).toBe(false);
    intent.select('a');
    expect(created()).toBe(false);
  });

  test('a selection and a switch of the view both stand, whichever came first', () => {
    const intent = new SwitchIntent();
    const view = intent.ask();
    const selected = intent.select('a');
    expect(view()).toBe(true);
    const later = intent.ask();
    expect(selected()).toBe(true);
    expect(later()).toBe(true);
  });

  test('what is deleted or purged calls off a request for it, and only for it', () => {
    const intent = new SwitchIntent();
    const view = intent.ask();
    const asked = intent.select('a');
    intent.gone(['b', 'c']);
    expect(asked()).toBe(true);
    intent.gone(['b', 'a']);
    expect(asked()).toBe(false);
    expect(view()).toBe(true);
  });

  test('a cleared selection or a restore calls off any request for an entity', () => {
    for (const ask of [(i: SwitchIntent) => i.select('a'), (i: SwitchIntent) => i.ask('a'), (i: SwitchIntent) => i.ask('')]) {
      const intent = new SwitchIntent();
      const asked = ask(intent);
      intent.gone();
      expect(asked()).toBe(false);
    }
  });

  test('a request for both an entity and a view ends with typing, though the entity alone would not', () => {
    const intent = new SwitchIntent();
    const [entity, view] = [intent.select('a'), intent.ask()];
    expect(entity() && view()).toBe(true);
    intent.typed();
    expect(entity()).toBe(true);
    expect(view()).toBe(false);
  });

  test('a selection gives way to typing in that one in the Inspector, not to typing elsewhere', () => {
    const intent = new SwitchIntent();
    const asked = intent.select('a');
    intent.typed();
    intent.typedInInspector('b');
    expect(asked()).toBe(true);
    intent.typedInInspector('a');
    expect(asked()).toBe(false);
  });
});
