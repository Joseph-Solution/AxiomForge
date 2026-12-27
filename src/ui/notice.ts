import type { DamagedEdit, InitReport } from '../store/interface';

// A message for the user about something that is not a fault of the app (e.g. a linked block was
// removed from its note). App shows it in the error toast like any error, but doesn't log it.

export class UserNotice extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserNotice';
  }
}

/** What to say when the app opens about what it couldn't save as it was left (InitReport); null for nothing. */
export function startNotice({ damagedEdits, droppedChanges }: InitReport): UserNotice | null {
  const several =
    droppedChanges > 1
      ? `${droppedChanges} changes to several cards on the board weren’t saved before the app closed. Some of those cards have changed or gone since, so none of those changes were made.`
      : droppedChanges === 1
        ? 'A change to several cards on the board wasn’t saved before the app closed. Some of those cards have changed or gone since, so none of that change was made.'
        : null;
  const messages = [damagedEditsNotice(damagedEdits)?.message, several].filter(Boolean);
  return messages.length > 0 ? new UserNotice(messages.join(' ')) : null;
}

/** About edits that were left staged and damaged; null for none. */
export function damagedEditsNotice(edits: readonly DamagedEdit[]): UserNotice | null {
  if (edits.length === 0) return null;
  const [{ name }] = edits;
  if (edits.length > 1) return new UserNotice(`${edits.length} unsaved edits were damaged, so your notes were left as they were. What is left of each edit is in a new note, at the top of the list.`);
  if (name === null) return new UserNotice('Some unsaved edits were damaged, so your notes were left as they were. What is left of them is in the new note “Damaged unsaved edits”.');
  return new UserNotice(`An unsaved edit to “${name}” was damaged, so the note was left as it was. What is left of the edit is in the new note “${name} (damaged edit)”.`);
}
