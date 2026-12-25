// One undo step that nothing joins (docs/architecture/undo.md#one-step-of-its-own).

import { closeHistory } from '@tiptap/pm/history';
import type { EditorView } from '@tiptap/pm/view';
import type { Transaction } from '@tiptap/pm/state';

/**
 * Dispatches `tr` as an undo step of its own, apart from what is typed right before it and right after. The
 * history joins edits made within half a second that touch each other. `closeHistory` on `tr` ends only the step
 * before it, so an empty transaction ends `tr`'s own.
 */
export function dispatchOwnStep(view: Pick<EditorView, 'state' | 'dispatch'>, tr: Transaction): void {
  view.dispatch(closeHistory(tr));
  view.dispatch(closeHistory(view.state.tr));
}
