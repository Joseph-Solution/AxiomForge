// Text typed before a new entity's editor is there (src/ui/typedAhead.ts).

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { endTyping, holdTyping, takeTyping, typingShows } from '../src/ui/typedAhead';

/** Just enough of an element and the document: there is no DOM here. */
class Field {
  value = '';
  className = '';
  style = { cssText: '' };
  onPage = true;
  private listeners = new Map<string, (event: unknown) => void>();
  setAttribute(): void {}
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, listener);
  }
  fire(type: string, event: unknown = {}): void {
    this.listeners.get(type)?.(event);
  }
  focus(): void {
    page.activeElement = this;
  }
  remove(): void {
    this.onPage = false;
  }
}

const made: Field[] = [];
const page = {
  activeElement: null as Field | null,
  createElement: () => made[made.push(new Field()) - 1],
  body: { append: () => {} },
};
const real = (globalThis as { document?: unknown }).document;
(globalThis as { document?: unknown }).document = page;
afterAll(() => void ((globalThis as { document?: unknown }).document = real));

const button = new Field();
let messages: string[] = [];
beforeEach(() => {
  endTyping();
  messages = [];
  made.length = 0;
  page.activeElement = button;
});

const report = (error: unknown) => void messages.push((error as Error).message);

/** A click on + Note, and what is typed after it. */
function click(text: string, kind: 'note' | 'relation' = 'note') {
  const open = holdTyping(kind, report);
  const field = made.at(-1)!;
  field.value = text;
  return { open, field };
}

/** The editor of `id` takes the focus. */
function mount(id: string) {
  const given: Array<{ lines: string[]; focus: boolean }> = [];
  const stop = takeTyping(id, (lines, focus) => given.push({ lines, focus }));
  return { given, stop };
}

describe('text typed ahead', () => {
  test('the field has the focus, and the editor of its entity takes the lines and the focus', () => {
    const { open, field } = click('one\n\ntwo');
    expect(page.activeElement).toBe(field);
    open('a');
    expect(mount('a').given).toEqual([{ lines: ['one', '', 'two'], focus: true }]);
    expect(field.onPage).toBe(false);
    // Nothing is left: the same editor mounting again only takes the focus, and nothing is named.
    expect(mount('a').given).toEqual([{ lines: [], focus: true }]);
    typingShows('b');
    expect(messages).toEqual([]);
  });

  test('a focus put elsewhere stays there; the text still goes in', () => {
    const { open } = click('typed');
    open('a');
    page.activeElement = button;
    expect(mount('a').given).toEqual([{ lines: ['typed'], focus: false }]);
  });

  test('characters being composed are taken when the composition ends', () => {
    const { open, field } = click('');
    field.fire('compositionstart');
    field.value = 'にほ';
    open('a');
    const { given } = mount('a');
    expect(given).toEqual([]);
    expect(field.onPage).toBe(true);
    field.value = '日本';
    field.fire('compositionend');
    expect(given).toEqual([{ lines: ['日本'], focus: true }]);
    expect(field.onPage).toBe(false);
  });

  test('an editor that has gone, or been given up on, takes nothing when the composition ends', () => {
    const first = click('gone');
    first.field.fire('compositionstart');
    first.open('a');
    const unmounted = mount('a');
    unmounted.stop();
    first.field.fire('compositionend');
    expect(unmounted.given).toEqual([]);

    const second = click('given up');
    second.field.fire('compositionstart');
    second.open('b');
    const left = mount('b');
    typingShows('c');
    second.field.fire('compositionend');
    expect(left.given).toEqual([]);
  });

  test('no entity: the message names the text, and the focus goes back', () => {
    const { open, field } = click('lost\nlines');
    open(null);
    expect(messages).toEqual(['“lost\nlines” wasn’t put into the new note.']);
    expect(field.onPage).toBe(false);
    expect(page.activeElement).toBe(button);
  });

  test('another entity or view instead, or an editor that can’t be loaded: the message', () => {
    const { open } = click('other', 'relation');
    typingShows('b'); // still being made: what is shown meanwhile says nothing
    expect(messages).toEqual([]);
    open('a');
    typingShows('a');
    expect(messages).toEqual([]);
    typingShows('b');
    click('view').open('a');
    typingShows(null);
    click('chunk').open('a');
    endTyping();
    expect(messages).toEqual([
      '“other” wasn’t put into the new relation.',
      '“view” wasn’t put into the new note.',
      '“chunk” wasn’t put into the new note.',
    ]);
  });

  test('a second click names the first text, whose own creation then changes nothing', () => {
    const first = click('first');
    const second = click('second');
    expect(messages).toEqual(['“first” wasn’t put into the new note.']);
    expect(first.field.onPage).toBe(false);
    first.open(null);
    expect(second.field.onPage).toBe(true);
    // The editor of another entity, mounting meanwhile, leaves the focus in the waiting field.
    expect(mount('a').given).toEqual([{ lines: [], focus: false }]);
    second.open('b');
    expect(mount('b').given).toEqual([{ lines: ['second'], focus: true }]);
    expect(messages.length).toBe(1);
  });

  test('nothing typed: no message', () => {
    click('').open(null);
    expect(messages).toEqual([]);
  });

  test('Tab moves on from where the focus was', () => {
    const { field } = click('x');
    field.fire('keydown', { key: 'Tab' });
    expect(page.activeElement).toBe(button);
  });
});
