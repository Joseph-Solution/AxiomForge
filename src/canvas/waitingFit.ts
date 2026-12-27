// **Fit** pressed while the board's cards are still loading (docs/architecture/canvas.md#fit-before-the-cards).
// Framing nothing is what an empty board does, so before they are there it would show, and keep, the wrong view.

export function waitingFit<T>() {
  let waiting = false;
  return {
    /** Fit pressed; `nodes` is undefined while the board is loading. */
    press(nodes: T | undefined, frame: (nodes: T) => void) {
      waiting = nodes === undefined;
      if (nodes !== undefined) frame(nodes);
    },
    /** The cards are there. */
    arrived(nodes: T, frame: (nodes: T) => void) {
      if (!waiting) return;
      waiting = false;
      frame(nodes);
    },
    /** Moved or zoomed since: that wins. */
    cancel() {
      waiting = false;
    },
  };
}
