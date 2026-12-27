import { describe, expect, test } from 'bun:test';
import { UserNotice, damagedEditsNotice } from '../src/ui/notice';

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
