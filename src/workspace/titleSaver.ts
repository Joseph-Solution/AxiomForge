// Saves the title a user types (EntityEditor). Each edit takes its place in the order of all edits when
// it is typed (IGraphStore.editStamp) and keeps it for good: a save that failed and is tried again, or
// is staged as the page goes, never replaces a title another window saved since. See
// docs/architecture/editor.md#save-pipeline and decision #103.

import { SaveScheduler } from '../editor/saveScheduler';
import { EntityNotFoundError, type IGraphStore } from '../store/interface';
import { UserNotice } from '../ui/notice';

interface TitleEdit {
  title: string;
  stamp: number;
}

export interface TitleSaverOptions {
  store: Pick<IGraphStore, 'editStamp' | 'patchEntity' | 'stageEdit'>;
  entityId: string;
  onError: (error: unknown) => void;
  /** A newer title, from another window, was kept instead of the last one typed here: show it. */
  onReplaced: (title: string) => void;
}

export class TitleSaver {
  private readonly store: TitleSaverOptions['store'];
  private readonly saver: SaveScheduler<TitleEdit>;
  private last: TitleEdit = { title: '', stamp: 0 };

  constructor({ store, entityId, onError, onReplaced }: TitleSaverOptions) {
    this.store = store;
    // Not debounced: a title patch takes milliseconds, so it has landed before a refresh right after
    // typing could cut it off. Saves still never overlap: keystrokes during a slow one (many notes
    // link here) become one save.
    this.saver = new SaveScheduler<TitleEdit>({
      snapshot: () => this.last,
      task: async (edit) => {
        let kept: string;
        try {
          kept = (await store.patchEntity(entityId, { title: edit.title }, { titleStamp: edit.stamp })).title ?? '';
        } catch (error) {
          if (!(error instanceof EntityNotFoundError)) throw error;
          // Nothing to rename, and retrying can't help: a pending save would block leaving the note.
          return onError(new UserNotice('This was permanently deleted in another tab or window. Type in its text to keep it as a note.'));
        }
        if (kept === edit.title || edit !== this.last) return; // saved, or typed on since: that edit decides
        onReplaced(kept);
        onError(new UserNotice(`The title “${edit.title}” wasn’t saved: this was renamed${kept ? ` “${kept}”` : ''} later, in another tab or window.`));
      },
      delayMs: 0,
      onError,
      stage: (edit) => store.stageEdit({ entityId, title: edit.title, titleStamp: edit.stamp }),
    });
  }

  /** The user typed: a new edit, also when the text is the same as before. */
  edit(title: string): void {
    this.last = { title, stamp: this.store.editStamp() };
    this.saver.schedule();
  }

  /** Save now what isn't, or try again what failed (SaveScheduler.flush). */
  flush(): Promise<void> {
    return this.saver.flush();
  }
}
