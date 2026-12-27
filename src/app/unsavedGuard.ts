// What keeps unsaved edits when the page or window goes away. App installs it, and so does the error
// screen that replaces App after a crash (AppErrorBoundary), so both keep exactly the same.
// See docs/architecture/editor.md (Save pipeline).

import { flushSavesOnPageExit, flushSavesOnWindowClose } from '../editor/saveScheduler';
import { graphStore, markTabOnPageExit, tabLock, type TabLock } from '../store';
import { viewSettings } from '../ui/viewSettings';

/** `onError` hears of edits that could be neither saved nor kept when the window closes. Returns a function that removes the listeners. */
export function guardUnsavedEdits(onError: (error: unknown) => void, target: Window = window, tab: TabLock = tabLock): () => void {
  const stops = [
    // Refreshing or closing the page starts every pending save as early as possible (best effort for
    // bodies; titles are already saved per keystroke). See saveScheduler.ts.
    flushSavesOnPageExit(target),
    // In the desktop app, closing the window waits for pending saves (and edits made meanwhile),
    // the view settings changed last, and every queued graph write.
    flushSavesOnWindowClose(onError, () => Promise.all([viewSettings.flush(), graphStore.flushWrites()]).then(() => {})),
    // A pan or a view switch just before a refresh: its setting is written as the page goes.
    viewSettings.flushOnPageExit(target),
  ];
  const stop = () => stops.forEach((each) => each());
  // Last, after everything above has written: the next tab may open now.
  stops.push(markTabOnPageExit(tab, target, stop));
  return stop;
}
