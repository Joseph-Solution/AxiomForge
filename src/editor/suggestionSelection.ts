// What Enter/Tab picks in a suggestion popup (`[[` links, `/` commands). Pure: no React, no DOM.
//
// The suggestion plugin fetches items asynchronously on every keystroke, and React draws the
// popup a moment after that. Answering Enter from what React last drew therefore acts on the
// previous query: it either does nothing (no items drawn yet, so Enter becomes a new line) or
// picks a result for the text minus the last letter. Instead, Enter is answered from the
// plugin's newest props; while their items are still loading, Enter waits for them.
// See docs/architecture/editor.md#slash-commands.

/** The parts of the suggestion plugin's props this needs. */
export interface SelectionSource<I> {
  items: I[];
  /** True while the items for the current query are being fetched. */
  loading?: boolean;
  /** Runs the suggestion's command over the current query's range. */
  command: (item: I) => void;
}

export class SuggestionSelection<I> {
  private readonly keyOf: (item: I) => string;
  private latest: SelectionSource<I> | null = null;
  private pendingConfirm = false;

  constructor(keyOf: (item: I) => string) {
    this.keyOf = keyOf;
  }

  /** Call from onStart and onUpdate with the plugin's props. Runs a confirm that was waiting for items. */
  update(props: SelectionSource<I>): void {
    this.latest = props;
    if (!this.pendingConfirm || props.loading) return;
    this.pendingConfirm = false;
    const item = props.items[0];
    // Deferred so the command doesn't dispatch from inside the plugin's view update.
    if (item !== undefined) queueMicrotask(() => props.command(item));
  }

  /**
   * Enter/Tab. `highlightedKey` is the item the popup shows as active; if the newest items don't
   * contain it (the popup is a render behind), the top item is picked. Returns true when handled.
   */
  confirm(highlightedKey: string | null): boolean {
    const props = this.latest;
    if (!props) return false;
    if (props.loading) {
      this.pendingConfirm = true; // swallow the key so it can't become a new line
      return true;
    }
    if (props.items.length === 0) return false;
    const item = props.items.find((candidate) => this.keyOf(candidate) === highlightedKey) ?? props.items[0];
    props.command(item);
    return true;
  }

  /** Any other key: the user kept typing, so a waiting Enter no longer applies. */
  cancelPending(): void {
    this.pendingConfirm = false;
  }

  /** onExit. */
  reset(): void {
    this.latest = null;
    this.pendingConfirm = false;
  }
}
