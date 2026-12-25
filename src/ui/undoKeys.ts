// Which undo a key goes to (T1.10, docs/architecture/undo.md): in the editor, the editor's own history;
// in a text field, the field's own undo; anywhere else, the window's graph history. Pure, so it runs
// in headless tests on plain objects shaped like a KeyboardEvent.

/** The parts of a KeyboardEvent and its target that decide where an undo goes. */
export interface UndoKeyEvent {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  /** Where the key was typed (the focused element); null for the page itself. */
  target: UndoKeyTarget | null;
}

export interface UndoKeyTarget {
  tagName?: string;
  /** For an input: its type ("text", "checkbox", …). */
  type?: string;
  /** True inside the editor (and any other contenteditable). */
  isContentEditable?: boolean;
  /** Inside a control whose keys are not the graph's (`data-undo`: a menu, the ⋮⋮ handle). */
  editorOwned?: boolean;
}

/** Input types that hold text, so Ctrl+Z there is the field's own undo. */
const TEXT_INPUTS = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']);

/** Typing goes here: the field or the editor keeps its own undo. */
export function isTextTarget(target: UndoKeyTarget | null): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName?.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  return tag === 'INPUT' && TEXT_INPUTS.has((target.type ?? '').toLowerCase());
}

/**
 * The letter the key means: `key` when it is a Latin letter, else the physical key (a Russian or
 * Greek layout types "я" with the Z key; Ctrl+Z still means undo there).
 */
export function keyLetter({ key, code }: Pick<UndoKeyEvent, 'key' | 'code'>): string {
  if (/^[a-z]$/i.test(key)) return key.toLowerCase();
  const physical = /^Key([A-Z])$/.exec(code);
  return physical ? physical[1].toLowerCase() : '';
}

/** Ctrl+Z (⌘Z) is undo; Ctrl+Shift+Z and Ctrl+Y are redo. Whatever the focus. */
export function undoCommand(event: Omit<UndoKeyEvent, 'target'>): 'undo' | 'redo' | null {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return null; // Ctrl+Alt is AltGr on some layouts
  const pressed = keyLetter(event);
  if (pressed === 'z') return event.shiftKey ? 'redo' : 'undo';
  if (pressed === 'y' && !event.shiftKey) return 'redo';
  return null;
}

/**
 * The graph history's command for this key, or null when it belongs to the editor (its body, its
 * block menu and handle), a field, or no one.
 */
export function graphUndoKey(event: UndoKeyEvent): 'undo' | 'redo' | null {
  if (event.isComposing) return null; // an input method is composing: the key is its
  if (isTextTarget(event.target) || event.target?.editorOwned) return null;
  return undoCommand(event);
}
