// Where Ctrl+Z goes (src/ui/undoKeys.ts, docs/architecture/undo.md).

import { describe, expect, test } from 'bun:test';
import { graphUndoKey, undoCommand, type UndoKeyEvent, type UndoKeyTarget } from '../src/ui/undoKeys';

const BUTTON: UndoKeyTarget = { tagName: 'BUTTON' };

const key = (k: string, extra: Partial<UndoKeyEvent> = {}): UndoKeyEvent => ({
  key: k,
  code: /^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : '',
  ctrlKey: true,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  target: BUTTON,
  ...extra,
});

describe('undo keys', () => {
  test('Ctrl+Z undoes; Ctrl+Shift+Z and Ctrl+Y redo; ⌘ works as Ctrl', () => {
    expect(undoCommand(key('z'))).toBe('undo');
    expect(undoCommand(key('Z', { shiftKey: true }))).toBe('redo');
    expect(undoCommand(key('y'))).toBe('redo');
    expect(undoCommand(key('z', { ctrlKey: false, metaKey: true }))).toBe('undo');
  });

  test('other keys and modifiers are not undo', () => {
    expect(undoCommand(key('z', { ctrlKey: false }))).toBeNull();
    expect(undoCommand(key('z', { altKey: true }))).toBeNull(); // Ctrl+Alt is AltGr
    expect(undoCommand(key('y', { shiftKey: true }))).toBeNull();
    expect(undoCommand(key('x'))).toBeNull();
  });

  test('a layout without Latin letters: the Z key still undoes', () => {
    expect(undoCommand(key('я', { code: 'KeyZ' }))).toBe('undo');
    expect(undoCommand(key('н', { code: 'KeyY' }))).toBe('redo');
    // AZERTY: the key labelled Z is "KeyW" physically, and key says "z": the letter wins
    expect(undoCommand(key('z', { code: 'KeyW' }))).toBe('undo');
    expect(undoCommand(key('w', { code: 'KeyZ' }))).toBeNull();
  });

  test('in the editor and in text fields, the key is theirs', () => {
    expect(graphUndoKey(key('z', { target: { tagName: 'DIV', isContentEditable: true } }))).toBeNull();
    expect(graphUndoKey(key('z', { target: { tagName: 'INPUT', type: 'text' } }))).toBeNull();
    expect(graphUndoKey(key('z', { target: { tagName: 'INPUT', type: 'search' } }))).toBeNull();
    expect(graphUndoKey(key('z', { target: { tagName: 'INPUT' } }))).toBeNull(); // no type is text
    expect(graphUndoKey(key('y', { target: { tagName: 'textarea' } }))).toBeNull();
  });

  test('anywhere else, it is the graph’s: buttons, list rows, a checkbox, the page itself', () => {
    expect(graphUndoKey(key('z'))).toBe('undo');
    expect(graphUndoKey(key('z', { target: { tagName: 'DIV' } }))).toBe('undo');
    expect(graphUndoKey(key('z', { target: { tagName: 'INPUT', type: 'checkbox' } }))).toBe('undo');
    expect(graphUndoKey(key('z', { target: null }))).toBe('undo');
    expect(graphUndoKey(key('y', { target: { tagName: 'BODY' } }))).toBe('redo');
  });

  test('in the editor’s own controls (the block menu, the ⋮⋮ handle), never the graph’s', () => {
    expect(graphUndoKey(key('z', { target: { tagName: 'BUTTON', editorOwned: true } }))).toBeNull();
    expect(graphUndoKey(key('y', { target: { tagName: 'DIV', editorOwned: true } }))).toBeNull();
  });

  test('while an input method composes, nothing of ours', () => {
    expect(graphUndoKey(key('z', { isComposing: true }))).toBeNull();
  });
});
