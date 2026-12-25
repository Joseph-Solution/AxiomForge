import type { DamagedEdit } from '../store/interface';

// A message for the user about something that is not a fault of the app (e.g. a linked block was
// removed from its note). App shows it in the error toast like any error, but doesn't log it.

export class UserNotice extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserNotice';
  }
}

/** What to say at the start about edits that were left staged and damaged (InitReport); null for none. */
export function damagedEditsNotice(edits: readonly DamagedEdit[]): UserNotice | null {
  if (edits.length === 0) return null;
  const [{ name }] = edits;
  if (edits.length > 1) return new UserNotice(`${edits.length} unsaved edits were damaged, so your notes were left as they were. What is left of each edit is in a new note, at the top of the list.`);
  if (name === null) return new UserNotice('Some unsaved edits were damaged, so your notes were left as they were. What is left of them is in the new note “Damaged unsaved edits”.');
  return new UserNotice(`An unsaved edit to “${name}” was damaged, so the note was left as it was. What is left of the edit is in the new note “${name} (damaged edit)”.`);
}
