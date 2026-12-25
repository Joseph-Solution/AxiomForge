// Page-wide guards for what a browser does by default but an app must not. Installed once by App.
// See docs/architecture/desktop-shell.md (Browser vs desktop).
//
// - Drops: a file, or a link dragged in from outside, dropped where no drop zone takes it, would
//   make the page navigate to it, replacing the app (with no back button on the desktop). Drop
//   zones (the whiteboard, the editor) claim their drags first with preventDefault, so they are
//   left alone; text dragged into an editable field keeps the browser's default (insert it).
// - Context menu (desktop only): the webview's page menu (Back, Refresh, Print, Save as) makes no
//   sense in an app. The app's own menus (docs/architecture/menus.md) take their right-clicks first. It stays where it is useful: in text fields and the editor (cut, copy, paste,
//   spelling), and over selected text (copy).

import { isTauri } from '@tauri-apps/api/core';
import { overSelectedText } from './menu';

export interface DragFacts {
  /** A drop zone already claimed this event (preventDefault). */
  handled: boolean;
  /** The drag carries files (dataTransfer.types includes 'Files'). */
  hasFiles: boolean;
  /** The pointer is over an input, textarea or contenteditable. */
  overEditable: boolean;
}

/** Whether the guard must refuse this dragover / drop so the browser can't navigate to it. */
export function shouldBlockDrop({ handled, hasFiles, overEditable }: DragFacts): boolean {
  if (handled) return false;
  return hasFiles || !overEditable; // an editable field only takes text, never a file
}

export interface ContextMenuFacts {
  overEditable: boolean;
  /** The pointer is on selected text (the menu offers Copy). */
  overSelection: boolean;
}

export function shouldBlockContextMenu({ overEditable, overSelection }: ContextMenuFacts): boolean {
  return !overEditable && !overSelection;
}

const EDITABLE = 'input, textarea, [contenteditable=""], [contenteditable="true"]';

function isEditable(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(EDITABLE) !== null;
}

/**
 * Install the guards on `target`. `desktop` adds the context-menu rule (default: in the Tauri app).
 * Returns a function that removes them.
 */
export function installWindowGuards(target: Window = window, desktop: boolean = isTauri()): () => void {
  const guardDrag = (event: DragEvent) => {
    const facts = {
      handled: event.defaultPrevented,
      hasFiles: event.dataTransfer?.types.includes('Files') ?? false,
      overEditable: isEditable(event.target),
    };
    if (!shouldBlockDrop(facts)) return;
    event.preventDefault();
    if (event.type === 'dragover' && event.dataTransfer) event.dataTransfer.dropEffect = 'none';
  };
  const guardMenu = (event: MouseEvent) => {
    const facts = { overEditable: isEditable(event.target), overSelection: overSelectedText(event) };
    if (shouldBlockContextMenu(facts)) event.preventDefault();
  };
  // Bubble phase: drop zones and the editor run first and claim what they handle.
  target.addEventListener('dragover', guardDrag);
  target.addEventListener('drop', guardDrag);
  if (desktop) target.addEventListener('contextmenu', guardMenu);
  return () => {
    target.removeEventListener('dragover', guardDrag);
    target.removeEventListener('drop', guardDrag);
    target.removeEventListener('contextmenu', guardMenu);
  };
}
