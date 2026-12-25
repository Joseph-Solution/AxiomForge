// Which stored bodies an editor's next save is made from (SaveContentOptions.baseVersions), so a save
// from a window that missed another window's save never overwrites it (docs/architecture/editor.md#save-pipeline).
// Pure, so it is unit-tested headless.

import { contentVersion } from '../core/version';

/**
 * Bodies this editor took for saving but hasn't heard back about; old ones are let go. Enough for a
 * minute of typing during one slow save (a snapshot every 300 ms at most): a staged body let go too
 * early is no longer replaced by the save that follows it, and the next start makes a copy of it.
 */
const MAX_UNCONFIRMED = 200;

export class BodyVersions {
  /** The version of the body last loaded or saved: the store held exactly this. */
  private confirmed: string;
  /**
   * Bodies taken for a save since then, oldest first: any of them may have landed, or be staged. Some
   * are never sent (a newer one replaced them while they waited). A body typed again after another is
   * listed twice, so the answer to the first doesn't forget what came between.
   */
  private unconfirmed: string[] = [];
  private discarded = new Set<string>();

  constructor(loaded: string) {
    this.confirmed = contentVersion(loaded);
  }

  /** A body was taken for a save or for staging: once sent, the store may hold it. */
  took(content: string): void {
    const version = contentVersion(content);
    this.discarded.delete(version); // typed again since the conflict: wanted after all
    if (this.unconfirmed.at(-1) === version) return; // e.g. staged, then saved
    this.unconfirmed.push(version);
    if (this.unconfirmed.length > MAX_UNCONFIRMED) this.unconfirmed.shift();
  }

  /** The store's body is `stored`, as this editor already knows. */
  holds(stored: string): boolean {
    return this.confirmed === contentVersion(stored) && this.unconfirmed.length === 0;
  }

  /** What a save can be made from: the confirmed body, or one of this editor's own unconfirmed ones. */
  bases(): string[] {
    return [...new Set([this.confirmed, ...this.unconfirmed])];
  }

  /**
   * `sent` was saved and the store now holds `stored` (sent, with its chips remapped). Bodies taken
   * before `sent` can no longer be stored; ones taken after it may still land.
   */
  saved(sent: string, stored: string): void {
    const index = this.unconfirmed.indexOf(contentVersion(sent));
    this.unconfirmed = this.unconfirmed.slice(index + 1);
    this.confirmed = contentVersion(stored);
  }

  /**
   * After a conflict: the editor now shows `stored`, and the bodies it took before are kept in the
   * conflict copy. A save of one of them still queued must be skipped (discarded), or it would make
   * a second copy.
   */
  reset(stored: string): void {
    this.confirmed = contentVersion(stored);
    this.discarded = new Set(this.unconfirmed);
    this.unconfirmed = [];
  }

  /** A body taken before the last conflict: already kept in the copy, never to be saved again. */
  isDiscarded(content: string): boolean {
    return this.discarded.has(contentVersion(content));
  }
}
