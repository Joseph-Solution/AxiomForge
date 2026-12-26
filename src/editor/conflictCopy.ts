// A save that finds its note changed in another tab or window goes to a conflict copy. This writes the
// copy until it holds what the editor does, so nothing typed meanwhile is lost, and only then shows the
// stored note (docs/architecture/editor.md#save-pipeline). Pure, so it is unit-tested headless.

import type { IGraphStore } from '../store/interface';

export class ConflictCopy {
  private unfinished: { id: string; held: string; stored: string } | null = null;
  private readonly store: Pick<IGraphStore, 'saveContent'>;
  private readonly latest: () => string;
  private readonly show: (stored: string) => void;

  /** `latest` is the editor's body, or the last one taken once it is closed. */
  constructor(store: Pick<IGraphStore, 'saveContent'>, latest: () => string, show: (stored: string) => void) {
    this.store = store;
    this.latest = latest;
    this.show = show;
  }

  /** The copy that may not hold all the text yet (being written, or a write of it failed), or null. */
  get id(): string | null {
    return this.unfinished?.id ?? null;
  }

  /** The copy `id` was made holding `held`; the note's body is `stored`. */
  made(id: string, held: string, stored: string): void {
    this.unfinished = { id, held, stored };
  }

  /**
   * Write the copy until it holds latest(), then show the stored body, with nothing awaited between that
   * check and `show`. A failed write rejects and keeps the copy, so the retry makes no second one.
   */
  async fill(): Promise<string> {
    const copy = this.unfinished!;
    for (let next = this.latest(); next !== copy.held; next = this.latest()) {
      // Purged in another tab meanwhile, it comes back rather than failing every retry.
      await this.store.saveContent(copy.id, next, { recreateAs: {} });
      copy.held = next;
    }
    this.unfinished = null;
    this.show(copy.stored);
    return copy.id;
  }
}
