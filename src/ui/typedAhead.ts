// What is typed right after + Note, New note in it or + Relation, before the new entity's editor is there
// (docs/architecture/editor.md#save-pipeline, decision #151). A field nobody sees holds it, and it
// leaves one way: that editor takes it, or a message names it.

import { UserNotice } from './notice';

interface Held {
  field: HTMLTextAreaElement;
  /** Where the focus was. */
  from: HTMLElement | null;
  kind: 'note' | 'relation';
  report: (error: unknown) => void;
  entityId: string | null;
  composing: boolean;
  /** Set by an editor that came while characters were being composed: it takes the text when that ends. */
  take: (() => void) | null;
}

let held: Held | null = null;

/**
 * The text isn't going into its entity (with `of`: only if it waits for that one). A focus still in the
 * field goes back where it was.
 */
export function endTyping(of?: string): void {
  const h = held;
  if (!h || (of && h.entityId !== of)) return;
  held = null;
  h.take = null;
  if (document.activeElement === h.field) h.from?.focus({ preventScroll: true });
  h.field.remove();
  if (h.field.value) h.report(new UserNotice(`“${h.field.value}” wasn’t put into the new ${h.kind}.`));
}

/** A field takes the focus. Call the result with the entity about to be opened, or null if there is none. */
export function holdTyping(kind: Held['kind'], report: Held['report']): (entityId: string | null) => void {
  endTyping();
  const field = document.createElement('textarea');
  field.className = 'typed-ahead';
  field.tabIndex = -1; // left with Tab, it is not come back to
  field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;pointer-events:none';
  field.setAttribute('aria-label', kind === 'relation' ? 'Relation notes' : 'Note text');
  const h: Held = { field, from: document.activeElement as HTMLElement | null, kind, report, entityId: null, composing: false, take: null };
  field.addEventListener('keydown', (e) => void (e.key === 'Tab' && h.from?.focus())); // Tab goes on from there
  field.addEventListener('compositionstart', () => void (h.composing = true));
  field.addEventListener('compositionend', () => {
    h.composing = false;
    h.take?.();
  });
  document.body.append(field);
  field.focus({ preventScroll: true });
  held = h;
  return (entityId) => {
    if (held !== h) return;
    if (entityId) h.entityId = entityId;
    else endTyping();
  };
}

/** The centre now shows the editor of `entityId`, or of none. */
export function typingShows(entityId: string | null): void {
  if (held?.entityId && held.entityId !== entityId) endTyping();
}

/**
 * For the editor of `entityId`, about to take the focus: `insert` gets the lines typed for it, and whether
 * to take the focus. Returns how to stop waiting for a composition.
 */
export function takeTyping(entityId: string, insert: (lines: string[], focus: boolean) => void): () => void {
  const h = held;
  if (h?.entityId !== entityId) {
    insert([], !h); // a field waiting for another entity keeps the focus
    return () => {};
  }
  const take = () => {
    held = null;
    insert(h.field.value ? h.field.value.split('\n') : [], document.activeElement === h.field);
    h.field.remove(); // after the editor has the focus, so no key falls between the two
  };
  if (h.composing) h.take = take;
  else take();
  return () => void (h.take = null);
}
