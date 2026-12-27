// A title typed while the entity is still being made: held until that write has landed, saved then as
// every title is (TitleSaver). If it isn't made, the text is named in the message, so it isn't lost
// silently. No React, and nothing about where the field is: tests/heldTitle.test.ts.

import type { IGraphStore } from '../store/interface';
import { UserNotice } from '../ui/notice';
import { TitleSaver } from './titleSaver';

export interface HeldTitleOptions {
  store: Pick<IGraphStore, 'editStamp' | 'patchEntity' | 'stageEdit'>;
  entityId: string;
  /**
   * Makes the entity, and calls `land` as soon as it is there: what was typed is saved then. False if it
   * wasn't made (and the reason has been shown).
   */
  make: (land: () => Promise<void>) => Promise<boolean>;
  onError: (error: unknown) => void;
}

export class HeldTitle {
  value = '';
  private shows: (title: string) => void = () => {};
  private readonly options: HeldTitleOptions;
  private saver: TitleSaver | null = null;

  constructor(options: HeldTitleOptions) {
    this.options = options;
  }

  get entityId(): string {
    return this.options.entityId;
  }

  type(value: string): void {
    this.value = value;
    this.saver?.edit(value);
  }

  /** Makes the entity, once. Not made: what was typed is named, so it isn't lost silently. */
  async make(): Promise<boolean> {
    const made = await this.options.make(() => this.land());
    if (!made && this.value) this.options.onError(new UserNotice(`“${this.value}” wasn’t saved: the note couldn’t be created.`));
    return made;
  }

  /** Saves what isn't, or tries again what failed. Rejects if it fails; with nothing made yet there is nothing to do. */
  flush(): Promise<void> {
    return this.saver?.flush() ?? Promise.resolve();
  }

  /** A newer title, from another window, was kept instead of the one typed: `shows` is told. */
  showAs(shows: (title: string) => void): void {
    this.shows = shows;
  }

  private land(): Promise<void> {
    const { store, entityId, onError } = this.options;
    this.saver = new TitleSaver({
      store,
      entityId,
      onError,
      onReplaced: (title) => {
        this.value = title;
        this.shows(title);
      },
    });
    if (this.value) this.saver.edit(this.value);
    return this.saver.flush().catch(() => {}); // reported; the note is made whatever its title's save does
  }
}
