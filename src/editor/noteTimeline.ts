// When Ctrl+Z in a note means "undo the move": a block moved to another note is a step of the window's
// graph history, not of the editor's (docs/architecture/undo.md#moved-blocks). This remembers where each
// such step falls among the editor's own undo events, so in its note the two read as one timeline.
// Pure, so it is unit-tested headless.

import { isHistoryTransaction, redoDepth, undoDepth } from '@tiptap/pm/history';
import { EditorState, type Plugin, type Transaction } from '@tiptap/pm/state';

export class NoteTimeline {
  /** Undo events the editor's history had after the last transaction. */
  private events: number;
  /** Events the editor's history let go of: it keeps about a hundred, so its count alone would repeat. */
  private dropped = 0;
  /** How often the history was emptied. */
  private emptied = 0;
  /** The depths at which each step was made, undone or redone last. */
  private marks = new WeakMap<object, { undo: number; redo: number; emptied: number }>();

  constructor(state: EditorState) {
    this.events = undoDepth(state);
  }

  /** After every transaction of the editor. */
  applied(tr: Transaction, state: EditorState): void {
    const now = undoDepth(state);
    // An edit can only add an event: fewer means the oldest were dropped.
    if (now < this.events && !isHistoryTransaction(tr)) this.dropped += this.events + 1 - now;
    this.events = now;
  }

  /**
   * The transaction that empties the editor's undo and redo history (decisions #133 and #137), for when a block left a
   * note or came back, a member was swapped, or a save conflict shows the stored note: what the history holds would
   * no longer be right. A step marked before is then older than anything the editor can undo.
   */
  startOver(state: EditorState): Transaction {
    const history: Plugin = state.plugins.find(({ spec }) => (spec.key as { key?: string } | undefined)?.key === 'history$')!;
    const empty = history.getState(EditorState.create({ doc: state.doc, plugins: [history] }));
    this.emptied++;
    this.dropped = 0;
    // The history takes the state it is given as its own, as after its undo.
    return state.tr.setMeta(history, { redo: false, historyState: empty });
  }

  /** `step` was just made, undone or redone: it is the newest change in this note. */
  mark(step: object, state: EditorState): void {
    this.marks.set(step, { undo: undoDepth(state) + this.dropped, redo: redoDepth(state), emptied: this.emptied });
  }

  /** Whether `step` (the graph history's next one) is what this key undoes or redoes, not the editor's next event. */
  isNext(step: object | null, command: 'undo' | 'redo', state: EditorState): boolean {
    const mark = step && this.marks.get(step);
    if (!mark) return false;
    // Marked before the history was emptied: next while nothing has been typed since.
    const at = mark.emptied === this.emptied ? mark : { undo: 0, redo: 0 };
    if (at.undo !== undoDepth(state) + this.dropped) return false;
    return command === 'undo' || at.redo === redoDepth(state);
  }
}
