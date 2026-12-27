// How the window asks whatever is being dragged to call it off, as an undo key does
// (docs/architecture/undo.md). Whoever holds a drag listens, and says so with preventDefault.

export const CANCEL_DRAG = 'axiomforge:cancel-drag';

/** True if something was being dragged, and now isn't. */
export const cancelDrag = (): boolean => !window.dispatchEvent(new Event(CANCEL_DRAG, { cancelable: true }));
