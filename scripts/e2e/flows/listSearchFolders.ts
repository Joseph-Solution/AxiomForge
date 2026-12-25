// List ordering, date groups, search, and folder flows (F62–F67).

import { CTRL, SHIFT, sleep } from '../cdp';
import {
  BOTH,
  EDITOR,
  FOLDER_ROW,
  SAVE_MS,
  SCROLL_LIST,
  chipsAre,
  clickUndo,
  eventually,
  expect,
  focusBodyEnd,
  folderCenter,
  listHas,
  listLacks,
  newNote,
  reload,
  rowCenter,
  showEditor,
  writeRows,
  type Flow,
} from './helpers';

export const listSearchFoldersFlows: Flow[] = [
  {
    id: 'F62',
    name: 'the list in order: date groups, which follow the day past midnight; pins first, with undo and without a new date; sorted by creation or name, either way; the order and the pins kept after a reload',
    platforms: BOTH,
    async run({ page }) {
      const today = new Date().setHours(0, 0, 0, 0);
      const day = 24 * 3_600_000;
      const older = new Date(2024, 4, 10, 12).getTime();
      const note = (n: string, createdAt: number, updatedAt: number) => ({
        id: `e2e-sort-${n}`, kind: 'note', title: `E2E Sort ${n}`, parentId: null, content: '', props: {}, linkOrigin: null, createdAt, updatedAt,
        deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [],
      });
      const rows = { entities: [note('2', older - day, Math.max(today, Date.now() - 60_000)), note('10', older, today - day / 4), note('old', older - 40 * day, older)], roles: [] };
      await writeRows(page, rows);
      await reload(page);
      await page.click('input.search');
      await page.type('E2E Sort');

      /** "# Today|2|# Yesterday|10": the headings and the notes, from the top. */
      const shown = () =>
        page.evaluate<string>(`[...document.querySelectorAll('.entity-list li')].sort((a, b) => a.offsetTop - b.offsetTop)
          .map((li) => li.classList.contains('list-group') ? '# ' + li.textContent : li.querySelector('.entity-name').textContent.replace('E2E Sort ', '')).join('|')`);
      const shows = (want: string, when: string) => eventually(shown, (l) => l === want, (l) => `${when}: ${l}, not ${want}`);
      const byDate = '# Today|2|# Yesterday|10|# May 2024|old';
      const pinnedByDate = '# Pinned|old|# Today|2|# Yesterday|10';
      const pinOf = (n: string) => `[aria-label="Pin E2E Sort ${n}"]`;
      await shows(byDate, 'by last edited');

      // Pinned with the mouse: first, and not edited.
      await page.hover('.entity-row', 'E2E Sort old');
      await page.click(pinOf('old'));
      await shows(pinnedByDate, 'old pinned');
      await page.press('z', CTRL);
      await shows(byDate, 'the pin undone: under its date, as before');
      await page.press('z', CTRL | SHIFT);
      await shows(pinnedByDate, 'the pin redone');
      // A double-click pins one: its second half, where the next row is by then, does nothing.
      const at = await page.hover(pinOf('2'));
      await page.clickAt(at, { clickCount: 1 });
      await shows('# Pinned|2|old|# Yesterday|10', '2 pinned');
      await page.clickAt(await page.hover(pinOf('old')), { clickCount: 2 });
      await sleep(SAVE_MS);
      await shows('# Pinned|2|old|# Yesterday|10', 'after the second half of a double-click');
      await page.press('z', CTRL);
      await shows(pinnedByDate, 'the pin of 2 undone');
      // With the keyboard: the focus stays on the button while its row moves.
      await page.evaluate(`document.querySelector(${JSON.stringify(pinOf('10'))}).focus()`);
      await page.press('Enter');
      await shows('# Pinned|10|old|# Today|2', '10 pinned with Enter');
      expect(await page.evaluate<boolean>(`document.activeElement === document.querySelector(${JSON.stringify(pinOf('10'))})`), 'pinning took the focus off the button');
      await page.press('Enter');
      await shows(pinnedByDate, '10 unpinned with Enter');

      const sortBy = async (first: string) => {
        await page.evaluate(`document.querySelector('[aria-label="Sort by"]').focus()`);
        await page.type(first); // a closed choice takes the option that starts with the letter
      };
      await sortBy('N');
      await shows('# Pinned|old|# Others|2|10', 'by name');
      await page.click('.sort-row button', 'A to Z');
      await shows('# Pinned|old|# Others|10|2', 'by name, turned round');
      await sleep(SAVE_MS);
      await reload(page);
      await page.click('input.search');
      await page.type('E2E Sort');
      await shows('# Pinned|old|# Others|10|2', 'after a reload');
      await sortBy('C');
      await shows('# Pinned|old|# May 2024|10|2', 'by creation');
      await page.click('.sort-row button', 'Newest first');
      await shows('# Pinned|old|# May 2024|2|10', 'by creation, oldest first');
      await sortBy('L');
      await shows(pinnedByDate, 'by last edited again, newest first');

      // Left open past midnight: the next day, without a click or a change.
      await page.evaluate(`(() => {
        const Real = Date;
        window.Date = class extends Real {
          constructor(...args) { super(...(args.length ? args : [Real.now() + ${day}])); }
          static now() { return Real.now() + ${day}; }
        };
        window.dispatchEvent(new Event('focus'));
      })()`);
      await shows('# Pinned|old|# Yesterday|2|# Last 7 days|10', 'a day later');

      await writeRows(page, rows, true);
      await sleep(SAVE_MS);
      await reload(page);
    },
  },
  {
    id: 'F63',
    name: 'search options: in titles, in text or both, between two days, edited or created; a new note shows whatever was searched; Reset puts the plain search back',
    platforms: BOTH,
    async run({ page }) {
      const day = (n: number) => new Date(2024, 4, n, 12).getTime();
      const note = (n: string, plainText: string, createdAt: number, updatedAt: number) => ({
        id: `e2e-find-${n}`, kind: 'note', title: n === 'bare' ? null : `E2E Find ${n}`, parentId: null, content: '', props: {}, linkOrigin: null, createdAt, updatedAt,
        deletedAt: null, deleteCause: null, hostId: null, plainText, linkTargets: [],
      });
      const rows = { entities: [note('one', 'a walrus', day(1), day(20)), note('walrus', 'nothing', day(10), day(21)), note('bare', 'Walrus first\nthen more', day(20), day(22))], roles: [] };
      await writeRows(page, rows);
      await reload(page);
      const shown = () =>
        page.evaluate<string>(`[...document.querySelectorAll('.entity-list .entity-name')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((n) => n.textContent.replace('E2E Find ', '')).join('|')`);
      const shows = (want: string, when: string) => eventually(shown, (l) => l === want, (l) => `${when}: ${l}, not ${want}`);
      const choose = async (label: string, first: string) => {
        await sleep(1100); // a choice adds what is typed within a second to what it looks for
        await page.evaluate(`document.querySelector('[aria-label="${label}"]').focus()`);
        await page.type(first);
      };
      const setDay = (label: string, value: string) =>
        page.evaluate(`(() => {
          const input = document.querySelector('[aria-label="${label}"]');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${value}');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);

      await page.click('input.search');
      await page.type('walrus');
      await shows('Walrus first|walrus|one', 'in titles and text');
      await page.click('.search-toggle');
      await choose('Search in', 'Titles o');
      await shows('Walrus first|walrus', 'in titles');
      await choose('Search in', 'Text');
      await shows('Walrus first|one', 'in text');
      await choose('Search in', 'Titles a');
      await setDay('From this day', '2024-05-21');
      await shows('Walrus first|walrus', 'edited from the 21st');
      await setDay('To this day', '2024-05-21');
      await shows('walrus', 'edited on the 21st, all day');
      await choose('Which date', 'C');
      await shows('', 'created on the 21st');
      expect((await page.text('.entity-list, .list-pane')).includes('No matches'), 'an empty result says so');
      await setDay('From this day', '2024-05-10');
      await shows('Walrus first|walrus', 'created from the 10th to the 21st');
      await page.click('.search-toggle');
      await page.waitFor(`!document.querySelector('.search-options') && document.querySelector('.search-toggle').classList.contains('active')`, 'the options closed, their button still marked');

      // A note made now is outside those dates and doesn't hold the word: it shows all the same.
      await newNote(page, 'E2E Find new');
      await page.waitFor(`document.querySelector('input.search').value === ''`, 'the search cleared');
      await page.click('.search-toggle');
      await page.waitFor(`document.querySelector('[aria-label="From this day"]').value === ''`, 'the dates cleared');

      await choose('Search in', 'Titles o');
      await page.click('input.search');
      await page.type('walrus');
      await shows('Walrus first|walrus', 'in titles again');
      await page.click('.search-options button', 'Reset');
      await shows('Walrus first|walrus|one', 'after Reset, the words kept');
      await page.click('.search-toggle');
      await page.waitFor(`!document.querySelector('.search-toggle').classList.contains('active')`, 'the button no longer marked');

      await writeRows(page, rows, true);
      await reload(page);
    },
  },
  {
    id: 'F64',
    name: 'search with a pattern: the same on both platforms; a wrong one says why and one that never ends is stopped, with the last results kept and the app never frozen; kept up to date as notes change',
    platforms: BOTH,
    async run({ page }) {
      const note = (n: string, plainText: string, updatedAt: number) => ({
        id: `e2e-pattern-${n}`, kind: 'note', title: `E2E Pattern ${n}`, parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 1, updatedAt,
        deletedAt: null, deleteCause: null, hostId: null, plainText, linkTargets: [],
      });
      const rows = { entities: [note('1', 'Invoice 2024-001\npaid', 1), note('2', 'see invoice 7', 2), note('3', `${'a'.repeat(45)}!`, 3)], roles: [] };
      await writeRows(page, rows);
      await reload(page);
      const problem = () => page.evaluate<string>(`document.querySelector('.search-problem')?.textContent ?? ''`);
      const shown = () =>
        page.evaluate<string>(`[...document.querySelectorAll('.entity-list .entity-name')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map((n) => n.textContent.replace('E2E Pattern ', '')).join('|')`);
      const shows = (want: string, when: string) => eventually(shown, (l) => l === want, (l) => `${when}: ${l}, not ${want}`);
      const says = (want: string, when: string) => eventually(problem, (l) => (want ? l.includes(want) : l === ''), (l) => `${when}: “${l}”, not “${want}”`);
      const search = async (text: string) => {
        await page.click('input.search');
        await page.press('a', CTRL);
        await page.type(text);
      };

      await page.click('.search-toggle');
      await page.click('.pattern-toggle');
      await search('^invoice \\d{4}-\\d+$');
      await shows('1', 'one line of one note');
      await search('invoice \\d');
      await shows('2|1', 'whatever the case');
      // In one piece: typed, the list keeps the last prefix whose search finished, which on a slow
      // machine is a short one that finds more.
      await page.click('input.search');
      await page.press('a', CTRL);
      await page.commit('invoice (');
      await says('isn’t complete', 'a wrong pattern');
      await shows('2|1', 'the last results, under a wrong pattern');

      // Stopped after two seconds, and the page answers all the while.
      await page.evaluate(`(() => {
        window.__gap = 0;
        let last = performance.now();
        window.__beat = setInterval(() => { const now = performance.now(); window.__gap = Math.max(window.__gap, now - last); last = now; }, 20);
      })()`);
      // In one piece, as a paste: typed, a part such as "^" or "^(a+)+" is a pattern that works, and
      // its results would be the last ones by the time the whole one is stopped (on a slow machine).
      await page.click('input.search');
      await page.press('a', CTRL);
      await page.commit('^(a+)+$');
      await says('takes too long', 'a pattern that never ends');
      await shows('2|1', 'the last results, under an endless pattern');
      const gap = await page.evaluate<number>(`(clearInterval(window.__beat), window.__gap)`);
      expect(gap < 1000, `the page stood still for ${Math.round(gap)} ms`);
      await search('pattern 3');
      await shows('3', 'another pattern, after the one that was stopped');
      await says('', 'the message gone');

      // A note that changes joins the results; a new one shows, with the pattern switch left on.
      await search('e2e pattern (1|new)$');
      await shows('1', 'before there is a new one');
      await newNote(page, 'E2E Pattern new');
      await search('e2e pattern (1|new)$');
      await shows('new|1', 'with the new one');
      await page.click('.editor-pane .title-input');
      await page.press('End');
      await page.type('er');
      await shows('1', 'once the new one is renamed');
      await page.click('.pattern-toggle');
      await shows('', 'the same text, not as a pattern');

      await writeRows(page, rows, true);
      await reload(page);
    },
  },
  {
    id: 'F65',
    name: 'find in this note with Ctrl+F: counted, next and previous round the ends, in names of links and folded sections; kept as the note changes; nothing edited, and Esc goes on typing at the match',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Findable target');
      await sleep(SAVE_MS);
      await newNote(page, 'E2E Find in note', 'A needle here');
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('## Folded');
      await page.press('Enter');
      await page.type('Needle, NEEDLE');
      await page.press('Enter');
      await page.type('[[E2E Findable target]]');
      await page.waitFor(chipsAre(['E2E Findable target']), 'the chip');
      await page.press('Enter');
      for (let i = 0; i < 60; i++) await page.press('Enter'); // a fold's section, longer than the window
      await page.type('the last needle');
      await sleep(SAVE_MS * 2);
      const edited = () => page.evaluate<string>(`document.querySelector(${JSON.stringify(EDITOR)}).textContent`);
      const before = await edited();
      const status = () => page.evaluate<string>(`document.querySelector('.find-count')?.textContent ?? 'no bar'`);
      const says = (want: string, when: string) => eventually(status, (s) => s === want, (s) => `${when}: “${s}”, not “${want}”`);
      const inView = `(() => {
        const match = document.querySelector('.editor-pane .find-current')?.getBoundingClientRect();
        const bar = document.querySelector('.find-bar').getBoundingClientRect();
        const pane = document.querySelector('.editor-pane').getBoundingClientRect();
        return !!match && match.height > 0 && match.bottom <= Math.min(pane.bottom, innerHeight) && match.top >= pane.top && !(match.top < bar.bottom && match.bottom > bar.top);
      })()`;

      await page.evaluate(`(() => {
        const heading = document.querySelector('.editor-pane .tiptap h2');
        const range = document.createRange();
        range.setStart(heading.firstChild, 0);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      })()`);
      await page.press('{', CTRL | SHIFT);
      await page.waitFor(`!!document.querySelector('.editor-pane .is-folded')`, 'the section folded');

      // From the list's search box too: it is the open note that is searched.
      await page.click('input.search');
      await page.press('f', CTRL);
      await page.waitFor(`document.activeElement?.classList.contains('find-input')`, 'the bar, with the cursor in it');
      await page.type('needle');
      await says('2 of 4', 'typed, from the cursor on the heading');
      expect(await page.evaluate<boolean>(`!!document.querySelector('.editor-pane .is-folded')`), 'typing left the fold closed');
      await page.press('Enter');
      await says('2 of 4', 'Enter opens the fold at that match');
      await page.waitFor(`!document.querySelector('.editor-pane .is-folded') && ${inView}`, 'the fold open, the match in view');
      await page.press('Enter');
      await page.press('Enter');
      await says('4 of 4', 'two further');
      await page.waitFor(inView, 'the last one scrolled to');
      await page.press('Enter');
      await says('1 of 4', 'round the end');
      await page.waitFor(inView, 'the first one scrolled to, clear of the bar');
      await page.press('Enter', SHIFT);
      await says('4 of 4', 'back round it');

      await page.click('[aria-label="Match case"]');
      await says('2 of 2', 'only in this case, still at the last one');
      await page.click('[aria-label="Match case"]');
      await page.click('.find-input');
      await page.press('a', CTRL);
      await page.type('findable');
      await says('1 of 1', 'in the name of a link');
      await page.waitFor(`!!document.querySelector('.editor-pane .find-current .relation-chip, .editor-pane .relation-chip.find-current') && ${inView}`, 'the link marked');
      await page.press('a', CTRL);
      await page.type('nowhere');
      await says('No matches', 'a text that isn’t there');

      // The note goes on being edited with the bar open; Esc there leaves the cursor after the match.
      await page.press('a', CTRL);
      await page.type('A need');
      await says('1 of 1', 'the first line');
      expect((await edited()) === before, 'finding changed the text');
      await page.press('Escape');
      await page.waitFor(`!document.querySelector('.find-bar') && !document.querySelector('.find-match')`, 'the bar and its marks gone');
      await page.type('y ');
      await page.waitFor(`document.querySelector('.editor-pane .tiptap p').textContent === 'A needy le here'`, 'typed after the match');
      await page.press('f', CTRL);
      await page.type('needle');
      await says('1 of 3', 'the one changed no longer counts');
      await page.press('z', CTRL); // in the bar's field: its own undo, never the note's
      expect(await page.evaluate<boolean>(`document.querySelector('.editor-pane .tiptap p').textContent === 'A needy le here'`), 'Ctrl+Z in the bar undid the note');
      await page.press('Escape');

      // The key is taken from the browser, whose own find would open too; on the whiteboard, with no note open, it isn't.
      const leftToBrowser = () =>
        page.evaluate<boolean>(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }))`);
      expect(!(await leftToBrowser()), 'the browser’s own find opens too');
      await page.waitFor(`document.activeElement?.classList.contains('find-input')`, 'the bar again');
      await page.press('Escape');
      await page.click('.view-switch button', 'Whiteboard');
      await page.waitFor(`!!document.querySelector('.canvas-pane')`, 'the whiteboard');
      expect(await leftToBrowser(), 'Ctrl+F is taken from the browser with no note open');
      await showEditor(page);
    },
  },
  {
    id: 'F66',
    name: 'folders: made, named and nested; a note moved with Move to folder… from the keyboard, or dragged onto a folder or to the top level; a closed folder opens under a drag; open folders kept after a reload; a search shows each result’s folder',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Filed A');
      await newNote(page, 'E2E Filed B');
      await sleep(SAVE_MS);
      const toastSays = (text: string) => page.waitFor(`document.querySelector('.toast')?.textContent.startsWith(${JSON.stringify(text)})`, `the toast “${text}”`);

      await page.click('.create-row button', '+ Folder');
      await page.waitFor(`document.activeElement?.classList.contains('folder-name-input')`, 'the new folder’s name, to type');
      await page.press('a', CTRL);
      await page.type('E2E Work');
      await page.press('Enter');
      await page.waitFor(`${FOLDER_ROW('E2E Work')}?.contains(document.activeElement)`, 'the folder named, its row focused');

      // Move to folder… from the keyboard: the button, then the picker's search and Enter.
      await rowCenter(page, 'E2E Filed A');
      await page.evaluate(`document.querySelector('[aria-label="Move E2E Filed A to a folder"]').focus()`);
      await page.press('Enter');
      await page.waitFor(`document.activeElement?.getAttribute('aria-label') === 'Find a folder'`, 'the picker, its search focused');
      await page.type('e2e wo');
      await page.press('Enter');
      await toastSays('Moved “E2E Filed A” to “E2E Work”');
      await page.waitFor(listLacks('E2E Filed A'), 'A inside the closed folder');
      await page.waitFor(`${FOLDER_ROW('E2E Work')}?.querySelector('.entity-time').textContent === '1'`, 'the folder counting it');

      await page.clickAt(await folderCenter(page, 'E2E Work'));
      await page.waitFor(`${FOLDER_ROW('E2E Work')}?.querySelector('[aria-expanded]').getAttribute('aria-expanded') === 'true'`, 'the folder open');
      await page.waitFor(listHas('E2E Filed A'), 'A shown inside it');
      expect(await page.evaluate<boolean>(`(${SCROLL_LIST})((rows) => rows.find((r) => r.querySelector('.entity-name').textContent === 'E2E Filed A')?.style.getPropertyValue('--depth') === '1')`), 'A not indented');

      await page.hover(`[aria-label="New folder in E2E Work"]`);
      await page.click(`[aria-label="New folder in E2E Work"]`);
      await page.waitFor(`document.activeElement?.classList.contains('folder-name-input')`, 'the subfolder’s name, to type');
      await page.press('a', CTRL);
      await page.type('E2E Inner');
      await page.press('Enter');
      await page.waitFor(`${FOLDER_ROW('E2E Inner')}?.style.getPropertyValue('--depth') === '1'`, 'the subfolder, inside E2E Work');

      // Dragged onto a closed folder, held there: it opens, so the drop can go deeper.
      const opened = await page.evaluate<string>(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const data = new DataTransfer();
        const fire = (el, type) => { const e = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }); el.dispatchEvent(e); return e.defaultPrevented; };
        const row = [...document.querySelectorAll('.entity-list li[aria-posinset]')].find((r) => r.querySelector('.entity-name').textContent === 'E2E Filed B');
        if (!row) return 'no row B';
        const source = row.querySelector('[draggable="true"]');
        fire(source, 'dragstart');
        const inner = ${FOLDER_ROW('E2E Inner')}.querySelector('.entity-row');
        if (!fire(inner, 'dragover')) return 'the folder refused the drag';
        for (let i = 0; i < 12; i++) { await wait(100); fire(inner, 'dragover'); }
        const open = ${FOLDER_ROW('E2E Inner')}.querySelector('[aria-expanded]').getAttribute('aria-expanded');
        fire(${FOLDER_ROW('E2E Inner')}.querySelector('.entity-row'), 'drop');
        fire(source, 'dragend');
        return open;
      })()`);
      expect(opened === 'true', `holding a drag over a closed folder: ${opened}`);
      await toastSays('Moved “E2E Filed B” to “E2E Inner”');
      await page.waitFor(`(${SCROLL_LIST})((rows) => rows.find((r) => r.querySelector('.entity-name').textContent === 'E2E Filed B')?.style.getPropertyValue('--depth') === '2')`, 'B two levels in');

      // To the top level: the strip that shows over the list while a note in a folder is dragged.
      const top = await page.evaluate<string>(`(async () => {
        const data = new DataTransfer();
        const fire = (el, type) => { const e = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }); el.dispatchEvent(e); return e.defaultPrevented; };
        const row = [...document.querySelectorAll('.entity-list li[aria-posinset]')].find((r) => r.querySelector('.entity-name').textContent === 'E2E Filed A');
        const source = row.querySelector('[draggable="true"]');
        fire(source, 'dragstart');
        await new Promise((r) => setTimeout(r, 200));
        const strip = document.querySelector('.top-drop');
        if (!strip) return 'no strip';
        const box = strip.getBoundingClientRect();
        if (document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) !== strip) return 'the strip is covered';
        if (!fire(strip, 'dragover')) return 'the strip refused it';
        fire(strip, 'drop');
        fire(source, 'dragend');
        await new Promise((r) => setTimeout(r, 200));
        return document.querySelector('.top-drop') ? 'the strip stayed' : 'ok';
      })()`);
      expect(top === 'ok', `dragged to the top level: ${top}`);
      await toastSays('Moved “E2E Filed A” to the top level');

      await sleep(SAVE_MS);
      await reload(page);
      await page.waitFor(`${FOLDER_ROW('E2E Work')}?.querySelector('[aria-expanded]').getAttribute('aria-expanded') === 'true'`, 'E2E Work still open after a reload');
      await page.waitFor(`${FOLDER_ROW('E2E Inner')}?.querySelector('[aria-expanded]').getAttribute('aria-expanded') === 'true'`, 'E2E Inner still open after a reload');

      await page.click('input.search');
      await page.type('E2E Filed');
      await page.waitFor(`!document.querySelector('.entity-list .folder-row')`, 'a search shows no folders');
      await eventually(
        () => page.evaluate<string>(`[...document.querySelectorAll('.entity-list li[aria-posinset]')].map((r) => r.querySelector('.entity-name').textContent + ':' + (r.querySelector('.entity-path')?.textContent ?? '')).sort().join('|')`),
        (paths) => paths === 'E2E Filed A:|E2E Filed B:E2E Work › E2E Inner',
        (paths) => `each result’s folder: ${paths}`,
      );
      await page.press('a', CTRL);
      await page.press('Backspace');
    },
  },
  {
    id: 'F67',
    name: 'folders: renamed with F2 (Esc keeps the name), never put inside themselves, and deleted with what was in them moving up a level; each undone and redone',
    platforms: BOTH,
    needs: ['F66'],
    async run({ page }) {
      const name = (folder: string) => page.evaluate<string>(`${FOLDER_ROW(folder)}?.querySelector('.entity-name, input')?.value ?? ${FOLDER_ROW(folder)}?.querySelector('.entity-name')?.textContent ?? 'none'`);
      const depthOf = (folder: string) => page.evaluate<string>(`${FOLDER_ROW(folder)}?.style.getPropertyValue('--depth') ?? 'none'`);
      const toastSays = (text: string) => page.waitFor(`document.querySelector('.toast')?.textContent.startsWith(${JSON.stringify(text)})`, `the toast “${text}”`);
      const focusFolder = (folder: string) => page.evaluate(`${FOLDER_ROW(folder)}.querySelector('.entity-row').focus()`);

      await page.waitFor(`!!${FOLDER_ROW('E2E Work')}`, 'E2E Work');
      await focusFolder('E2E Work');
      await page.press('F2');
      await page.waitFor(`document.activeElement?.classList.contains('folder-name-input')`, 'the name, to type');
      await page.type('Gone');
      await page.press('Escape');
      await page.waitFor(`${FOLDER_ROW('E2E Work')}?.contains(document.activeElement)`, 'Esc: the name kept, the row focused again');
      await focusFolder('E2E Work');
      await page.press('F2');
      await page.press('a', CTRL);
      await page.type('E2E Office');
      await page.press('Enter');
      await page.waitFor(`!!${FOLDER_ROW('E2E Office')} && !${FOLDER_ROW('E2E Work')}`, 'renamed');
      await page.press('z', CTRL);
      await page.waitFor(`!!${FOLDER_ROW('E2E Work')}`, 'the rename undone');

      // Never inside itself, nor inside its own subfolder.
      await page.hover(`[aria-label="Move E2E Work to a folder"]`);
      await page.click(`[aria-label="Move E2E Work to a folder"]`);
      await page.waitFor(`!!document.querySelector('.folder-picker')`, 'the picker');
      const choices = await page.evaluate<string[]>(`[...document.querySelectorAll('.folder-picker [role=option] .block-menu-title')].map((n) => n.textContent)`);
      expect(choices[0] === 'Top level' && !choices.includes('E2E Work') && !choices.includes('E2E Inner'), `offered: ${choices.join(', ')}`);
      await page.press('Escape');
      await page.waitFor(`!document.querySelector('.folder-picker')`, 'the picker closed');
      await page.waitFor(`document.activeElement?.getAttribute('aria-label') === 'Move E2E Work to a folder'`, 'the focus back on the button that opened it');

      await page.hover(`[aria-label="Delete folder E2E Work"]`);
      await page.click(`[aria-label="Delete folder E2E Work"]`);
      await toastSays('Deleted folder “E2E Work”. What was in it moved up.');
      await page.waitFor(`!${FOLDER_ROW('E2E Work')}`, 'the folder gone');
      expect((await depthOf('E2E Inner')) === '0', 'its subfolder at the top level');
      await page.waitFor(listHas('E2E Filed B'), 'the note in the subfolder kept');
      await clickUndo(page);
      await page.waitFor(`!!${FOLDER_ROW('E2E Work')}`, 'the folder back');
      await page.waitFor(`${FOLDER_ROW('E2E Inner')}?.style.getPropertyValue('--depth') === '1'`, 'its subfolder back inside it');
      await page.click('.toast button', 'Redo');
      await page.waitFor(`!${FOLDER_ROW('E2E Work')}`, 'deleted again');
      await page.press('z', CTRL);
      await page.waitFor(`!!${FOLDER_ROW('E2E Work')} && ${FOLDER_ROW('E2E Inner')}?.style.getPropertyValue('--depth') === '1'`, 'back again');
      expect((await name('E2E Work')) === 'E2E Work', 'the name');
    },
  },
];
