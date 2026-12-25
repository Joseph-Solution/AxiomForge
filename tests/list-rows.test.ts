// The order and groups of the entity list (src/list/listRows.ts).

import { describe, expect, test } from 'bun:test';
import type { EntitySummary, Folder } from '../src/core/types';
import type { JsonValue } from '../src/store/interface';
import { DEFAULT_SORT, dateLabels, directionLabel, listRows, parseOpenFolders, parseSort, sortBy, startOfDay, type FolderView, type ListRow, type ListSort } from '../src/list/listRows';
import { folderChoices } from '../src/list/folderChoices';

const now = new Date(2026, 11, 20, 15, 30); // Sunday, 20 December 2026, local time
const at = (year: number, month: number, day: number, h = 0, min = 0, s = 0, ms = 0) => new Date(year, month, day, h, min, s, ms).getTime();

const item = (id: string, extra: Partial<EntitySummary> = {}): EntitySummary => ({
  id, kind: 'note', name: id, titled: true, createdAt: now.getTime(), updatedAt: now.getTime(), pinnedAt: null, folderId: null, ...extra,
});
/** "# Today", "a", "b" */
const shown = (entities: EntitySummary[], sort: ListSort = DEFAULT_SORT) =>
  listRows(entities, sort, now).map((row) => (row.kind === 'header' ? `# ${row.label}` : row.kind === 'folder' ? `> ${row.folder.name}` : row.entity.id));

describe('the groups of a list sorted by date', () => {
  test('each begins at local midnight, and covers whole days', () => {
    const label = dateLabels(now);
    expect(label(at(2026, 11, 21))).toBe('Later');
    expect(label(at(2026, 11, 20, 23, 59, 59, 999))).toBe('Today');
    expect(label(at(2026, 11, 20))).toBe('Today');
    expect(label(at(2026, 11, 20) - 1)).toBe('Yesterday');
    expect(label(at(2026, 11, 19))).toBe('Yesterday');
    expect(label(at(2026, 11, 19) - 1)).toBe('Last 7 days');
    expect(label(at(2026, 11, 14))).toBe('Last 7 days'); // seven days with today
    expect(label(at(2026, 11, 14) - 1)).toBe('December 2026');
    expect(label(at(2026, 11, 1))).toBe('December 2026');
    expect(label(at(2026, 11, 1) - 1)).toBe('November 2026');
    expect(label(at(2025, 11, 31))).toBe('December 2025');
    expect(label(0)).toBe(`${new Date(0).getFullYear() === 1970 ? 'January 1970' : 'December 1969'}`);
  });

  test('early in January, the days before are last year’s', () => {
    const label = dateLabels(new Date(2027, 0, 1, 0, 0));
    expect(label(at(2026, 11, 31, 23, 59))).toBe('Yesterday');
    expect(label(at(2026, 11, 26))).toBe('Last 7 days');
    expect(label(at(2026, 11, 25))).toBe('December 2026');
  });

  test('a day is a calendar day, whatever its length', () => {
    for (let day = 0; day < 400; day++) {
      const noon = new Date(2026, 0, 1 + day, 12);
      const start = new Date(startOfDay(noon, 1));
      expect([start.getHours(), start.getMinutes()]).toEqual([0, 0]);
      expect(dateLabels(noon)(noon.getTime() - 24 * 3_600_000)).toBe('Yesterday');
    }
  });
});

describe('the rows of the list', () => {
  const old = item('old', { updatedAt: at(2026, 9, 2), createdAt: at(2026, 9, 1) });
  const week = item('week', { updatedAt: at(2026, 11, 16), createdAt: at(2026, 2, 1) });
  const today = item('today', { updatedAt: at(2026, 11, 20, 9), createdAt: at(2026, 9, 5) });

  test('by last edited, newest first, under their dates; the other way round, the groups turn too', () => {
    expect(shown([old, today, week])).toEqual(['# Today', 'today', '# Last 7 days', 'week', '# October 2026', 'old']);
    expect(shown([old, today, week], { by: 'edited', descending: false })).toEqual(['# October 2026', 'old', '# Last 7 days', 'week', '# Today', 'today']);
  });

  test('by creation, grouped by that date', () => {
    expect(shown([old, today, week], sortBy('created'))).toEqual(['# October 2026', 'today', 'old', '# March 2026', 'week']);
  });

  test('by name: numbers by their value, capitals beside small letters, no groups', () => {
    const named = ['Note 10', 'note 2', 'Éclair', 'Zoo', 'apple', 'Note 1', 'eclairs'].map((name) => item(name));
    expect(shown(named, sortBy('name'))).toEqual(['apple', 'Éclair', 'eclairs', 'Note 1', 'note 2', 'Note 10', 'Zoo']);
    expect(shown(named, { by: 'name', descending: true })).toEqual(['Zoo', 'Note 10', 'note 2', 'Note 1', 'eclairs', 'Éclair', 'apple']);
  });

  test('pinned items come first in every order, in that order, and not again below', () => {
    const pins = [item('b', { pinnedAt: 1, updatedAt: 5, createdAt: 9 }), item('a', { pinnedAt: 2, updatedAt: 3, createdAt: 2 })];
    expect(shown([old, ...pins, today])).toEqual(['# Pinned', 'b', 'a', '# Today', 'today', '# October 2026', 'old']);
    expect(shown([old, ...pins], { by: 'edited', descending: false })).toEqual(['# Pinned', 'a', 'b', '# October 2026', 'old']);
    expect(shown([old, ...pins, today], sortBy('name'))).toEqual(['# Pinned', 'a', 'b', '# Others', 'old', 'today']);
    expect(shown(pins, sortBy('name'))).toEqual(['# Pinned', 'a', 'b']); // nothing to set them apart from
  });

  test('the same names or dates are in a fixed order, whatever order the store gave', () => {
    const same = ['c', 'a', 'b'].map((id) => item(id, { name: 'same' }));
    for (const sort of [DEFAULT_SORT, sortBy('created'), sortBy('name')]) {
      expect(shown(same, sort)).toEqual(shown([...same].reverse(), sort));
    }
  });

  test('positions count the items, not the headers; never two headers in a row, nor one at the end', () => {
    const many = Array.from({ length: 300 }, (_, i) => item(`n${i}`, { updatedAt: now.getTime() - i * 40 * 3_600_000, pinnedAt: i % 50 === 0 ? i + 1 : null }));
    for (const sort of [DEFAULT_SORT, { by: 'edited', descending: false } as const, sortBy('name')]) {
      const rows = listRows(many, sort, now);
      expect(rows.flatMap((row) => (row.kind === 'item' ? [row.position] : []))).toEqual(many.map((_, i) => i + 1));
      expect(rows.some((row, i) => row.kind === 'header' && rows[i + 1]?.kind !== 'item')).toBe(false);
      const headers = rows.flatMap((row) => (row.kind === 'header' ? [row.label] : []));
      expect(new Set(headers).size).toBe(headers.length);
    }
    expect(listRows([], DEFAULT_SORT, now)).toEqual([]);
  });

  test('sorting 50,000 items by name is quick enough to do on every change', () => {
    const many = Array.from({ length: 50_000 }, (_, i) => item(`n${i}`, { name: `Meeting notes ${(i * 7919) % 50_000} about things` }));
    const start = performance.now();
    listRows(many, sortBy('name'), now);
    console.log(`50,000 by name: ${Math.round(performance.now() - start)} ms`);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe('the kept sort', () => {
  test('reads back what was written, and nothing else', () => {
    for (const by of ['edited', 'created', 'name'] as const) expect(parseSort({ ...sortBy(by) })).toEqual(sortBy(by));
    const bad: Array<JsonValue | null> = [null, 'name', 3, [], {}, { by: 'size', descending: true }, { by: 'name' }, { by: 'name', descending: 'yes' }];
    for (const value of bad) expect(parseSort(value)).toBeNull();
  });

  test('says which way it goes', () => {
    expect([sortBy('edited'), sortBy('name'), { by: 'created', descending: false } as const, { by: 'name', descending: true } as const].map(directionLabel)).toEqual([
      'Newest first', 'A to Z', 'Oldest first', 'Z to A',
    ]);
  });
});

describe('folders in the list (T1.16)', () => {
  const folder = (id: string, parentId: string | null = null, name = id): Folder => ({ id, name, parentId, createdAt: 0, updatedAt: 0, deletedAt: null });
  const folders = [folder('Work'), folder('plans', 'Work', 'Plans'), folder('Home'), folder('deep', 'plans', 'Deep'), folder('Archive 10'), folder('Archive 9')];
  const view = (open: string[], flat = false): FolderView => ({ folders, open: new Set(open), flat });
  /** "  > Plans (2)", "    a", "  # Today" */
  const drawn = (rows: ListRow[]) =>
    rows.map((row) => {
      const indent = '  '.repeat(row.depth);
      if (row.kind === 'header') return `${indent}# ${row.label}`;
      if (row.kind === 'folder') return `${indent}${row.open ? 'v' : '>'} ${row.folder.name} (${row.count})`;
      return `${indent}${row.entity.id}${row.path ? ` [${row.path}]` : ''}`;
    });
  const a = item('a', { folderId: 'plans', updatedAt: at(2026, 11, 20, 9) });
  const b = item('b', { folderId: 'plans', updatedAt: at(2026, 9, 2) });
  const c = item('c', { folderId: 'deep' });
  const d = item('d', { folderId: 'Home' });
  const top = item('top', { updatedAt: at(2026, 11, 20, 8) });
  const lost = item('lost', { folderId: 'deleted elsewhere', updatedAt: at(2026, 11, 19) });
  const all = [a, b, c, d, top, lost];

  test('folders come first, A to Z with numbers by value; open ones show what is in them, indented, in date groups', () => {
    expect(drawn(listRows(all, DEFAULT_SORT, now, view([])))).toEqual([
      '> Archive 9 (0)', '> Archive 10 (0)', '> Home (1)', '> Work (3)', '# Today', 'top', '# Yesterday', 'lost',
    ]);
    expect(drawn(listRows(all, DEFAULT_SORT, now, view(['Work', 'plans', 'Home'])))).toEqual([
      '> Archive 9 (0)', '> Archive 10 (0)',
      'v Home (1)', '  # Today', '  d',
      'v Work (3)', '  v Plans (3)', '    > Deep (1)', '    # Today', '    a', '    # October 2026', '    b',
      '# Today', 'top', '# Yesterday', 'lost',
    ]);
    // Open inside a closed folder shows nothing; by name there are no date groups.
    expect(drawn(listRows(all, sortBy('name'), now, view(['plans', 'deep'])))).toEqual([
      '> Archive 9 (0)', '> Archive 10 (0)', '> Home (1)', '> Work (3)', 'lost', 'top',
    ]);
    expect(drawn(listRows(all, { by: 'name', descending: true }, now, view(['Work', 'plans'])))).toEqual([
      '> Archive 9 (0)', '> Archive 10 (0)', '> Home (1)', 'v Work (3)', '  v Plans (3)', '    > Deep (1)', '    b', '    a', 'top', 'lost',
    ]);
  });

  test('pinned items stay at the top, with their folder; the folders then have a heading of their own', () => {
    const pinned = { ...c, pinnedAt: 1 };
    expect(drawn(listRows([a, pinned, top], DEFAULT_SORT, now, view(['Work', 'plans', 'deep'])))).toEqual([
      '# Pinned', 'c [Work › Plans › Deep]', '# Folders', '> Archive 9 (0)', '> Archive 10 (0)', '> Home (0)',
      'v Work (1)', '  v Plans (1)', '    v Deep (0)', '    # Today', '    a', '# Today', 'top',
    ]);
    expect(drawn(listRows([pinned, top], sortBy('name'), now, view([])))).toContain('# Others');
  });

  test('a search is one list, each item with its folder', () => {
    expect(drawn(listRows([a, top, lost], DEFAULT_SORT, now, view(['Work'], true)))).toEqual(['# Today', 'a [Work › Plans]', 'top', '# Yesterday', 'lost']);
  });

  test('positions count items only; every key is unique, though labels repeat', () => {
    const rows = listRows(all, DEFAULT_SORT, now, view(['Work', 'plans', 'Home']));
    expect(rows.flatMap((row) => (row.kind === 'item' ? [row.position] : []))).toEqual([1, 2, 3, 4, 5]);
    const keys = rows.map((row) => (row.kind === 'header' ? row.key : row.kind === 'folder' ? row.folder.id : row.entity.id));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('folders in a loop are each drawn once, the loop broken at the top level as the store would; none is out of sight', () => {
    const loop = [folder('x', 'y'), folder('y', 'x'), folder('z', 'z')];
    const n = item('n', { folderId: 'y' });
    expect(drawn(listRows([n], DEFAULT_SORT, now, { folders: loop, open: new Set(['x', 'y', 'z']), flat: false }))).toEqual([
      'v x (1)', '  v y (1)', '    # Today', '    n', 'v z (0)',
    ]);
    expect(drawn(listRows([n], DEFAULT_SORT, now, { folders: loop, open: new Set(), flat: true }))).toEqual(['# Today', 'n [x › y]']);
    expect(folderChoices(loop, '', 'x').map((c) => c.name)).toEqual(['Top level', 'z']);
  });

  // Linear, but for the sort: 50,000 take about 50 ms. Grouping that copies a folder's list for each
  // note took 5 s here, and 0.2 s at 10,000, which a looser bound let through.
  test('50,000 notes in one open folder, or at the top level beside an empty folder, are laid out quickly', () => {
    for (const [folderId, open] of [['plans', ['Work', 'plans']], [null, []]] as const) {
      const many = Array.from({ length: 50_000 }, (_, i) => item(`n${i}`, { folderId, updatedAt: now.getTime() - i * 3_600_000 }));
      const started = performance.now();
      const rows = listRows(many, DEFAULT_SORT, now, view([...open]));
      const took = performance.now() - started;
      expect(rows.filter((row) => row.kind === 'item')).toHaveLength(50_000);
      console.log(`50,000 in ${folderId ?? 'the top level'}: ${Math.round(took)} ms`);
      expect(took).toBeLessThan(500);
    }
  });

  test('the open folders are kept as a list of ids', () => {
    expect(parseOpenFolders(['a', 'b'])).toEqual(['a', 'b']);
    for (const bad of [null, 'a', [1], { a: 1 }] as JsonValue[]) expect(parseOpenFolders(bad)).toBeNull();
  });

  test('Move to folder… offers the top level and every folder as a tree; a folder never inside itself', () => {
    const names = (search: string, moving: string | null) =>
      folderChoices(folders, search, moving).map((c) => `${'  '.repeat(c.depth)}${c.name}${c.path ? ` [${c.path}]` : ''}`);
    expect(names('', null)).toEqual(['Top level', 'Archive 9', 'Archive 10', 'Home', 'Work', '  Plans', '    Deep']);
    expect(names('', 'plans')).toEqual(['Top level', 'Archive 9', 'Archive 10', 'Home', 'Work']);
    expect(names('DEE', null)).toEqual(['Deep [Work › Plans]']);
    expect(names('archive 1', null)).toEqual(['Archive 10']);
    expect(names('top', null)).toEqual(['Top level']);
    expect(names('nothing', null)).toEqual([]);
  });
});
