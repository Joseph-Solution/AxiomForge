import { describe, expect, test } from 'bun:test';
import { UserNotice, damagedEditsNotice, startNotice } from '../src/ui/notice';

describe('damagedEditsNotice', () => {
  const edit = (name: string | null) => ({ name, copyId: 'c' });

  test('says which note an edit was made in and where what is left of it is; nothing for none', () => {
    expect(damagedEditsNotice([])).toBeNull();
    const one = damagedEditsNotice([edit('Plan')])!;
    expect(one).toBeInstanceOf(UserNotice);
    expect(one.message).toContain('“Plan” was damaged, so the note was left as it was');
    expect(one.message).toContain('“Plan (damaged edit)”');
    expect(damagedEditsNotice([edit(null)])!.message).toContain('“Damaged unsaved edits”');
    expect(damagedEditsNotice([edit('Plan'), edit('Log')])!.message).toStartWith('2 unsaved edits were damaged');
  });
});

describe('startNotice', () => {
  const report = (droppedChanges: number, name?: string) => ({ damagedEdits: name ? [{ name, copyId: 'c' }] : [], droppedChanges });

  test('says that a change to several cards wasn’t made, how many, and beside a damaged edit; nothing for neither', () => {
    expect(startNotice(report(0))).toBeNull();
    expect(startNotice(report(1))!.message).toBe('A change to several cards on the board wasn’t saved before the app closed. Some of those cards have changed or gone since, so none of that change was made.');
    expect(startNotice(report(2))!.message).toStartWith('2 changes to several cards on the board weren’t saved');
    const both = startNotice(report(1, 'Plan'))!.message;
    expect(both).toContain('“Plan (damaged edit)”');
    expect(both).toContain('A change to several cards');
    expect(startNotice(report(0, 'Plan'))!.message).toBe(damagedEditsNotice(report(0, 'Plan').damagedEdits)!.message);
  });
});
