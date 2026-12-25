import { describe, expect, test } from 'bun:test';
import { shouldBlockContextMenu, shouldBlockDrop } from '../src/ui/windowGuards';

describe('window guards', () => {
  test('a drop nobody claimed can never navigate the page away', () => {
    // A file: refused everywhere, even over the editor (it would open the file in the window).
    expect(shouldBlockDrop({ handled: false, hasFiles: true, overEditable: false })).toBe(true);
    expect(shouldBlockDrop({ handled: false, hasFiles: true, overEditable: true })).toBe(true);
    // A link or text from outside, over the list or the board: refused (the page would follow it).
    expect(shouldBlockDrop({ handled: false, hasFiles: false, overEditable: false })).toBe(true);
    // Text into the editor or a text field: the browser inserts it.
    expect(shouldBlockDrop({ handled: false, hasFiles: false, overEditable: true })).toBe(false);
  });

  test('drop zones that claimed the drag (whiteboard, editor) are left alone', () => {
    expect(shouldBlockDrop({ handled: true, hasFiles: false, overEditable: false })).toBe(false);
    expect(shouldBlockDrop({ handled: true, hasFiles: true, overEditable: true })).toBe(false);
  });

  test('the page menu only shows where it is useful: text fields, the editor, selected text', () => {
    expect(shouldBlockContextMenu({ overEditable: false, overSelection: false })).toBe(true);
    expect(shouldBlockContextMenu({ overEditable: true, overSelection: false })).toBe(false);
    expect(shouldBlockContextMenu({ overEditable: false, overSelection: true })).toBe(false);
  });
});
