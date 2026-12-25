// Trash restore/purge and large-graph / scale flows (F34–F38).

import { CTRL, SHIFT, sleep } from '../cdp';
import {
  BOTH,
  EDITOR,
  LIST_COUNT,
  SAVE_MS,
  chipsAre,
  closeTrash,
  deleteNote,
  eventually,
  expect,
  focusBodyEnd,
  listHas,
  listIsOnly,
  listLacks,
  listNames,
  newNote,
  openTrash,
  reload,
  selectNote,
  trashHas,
  waitReady,
  type Flow,
} from './helpers';

export const trashAndScaleFlows: Flow[] = [
  {
    id: 'F34',
    name: 'Trash: two linked notes deleted, then restored in the order they went, come back with their link, also after a reload',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Trash target', 'target text');
      await newNote(page, 'E2E Trash source');
      await focusBodyEnd(page);
      await page.type('[[E2E Trash target]]');
      await page.waitFor(chipsAre(['E2E Trash target']), 'the link');
      await sleep(SAVE_MS);
      for (const title of ['E2E Trash source', 'E2E Trash target']) {
        await deleteNote(page, title);
        await page.waitFor(listLacks(title), `"${title}" gone from the list`);
      }
      await reload(page); // long past any Undo toast
      await openTrash(page);
      const top = await page.evaluate<string[]>(`[...document.querySelectorAll('.trash-name')].slice(0, 2).map((e) => e.textContent)`);
      expect(top.join() === 'E2E Trash target,E2E Trash source', `the Trash starts with: ${top.join()}`);
      for (const title of ['E2E Trash source', 'E2E Trash target']) {
        await page.click(`[aria-label="Restore ${title}"]`);
        await page.waitFor(`!(${trashHas(title)})`, `"${title}" out of the Trash`);
      }
      await closeTrash(page);
      await selectNote(page, 'E2E Trash source');
      await page.waitFor(`${chipsAre(['E2E Trash target'])} && !!document.querySelector('${EDITOR} .relation-chip.ok')`, 'a working link');
    },
  },
  {
    id: 'F35',
    name: 'Trash: a permanent delete asks first, a double-click never confirms it or touches the next row, and Empty Trash empties it',
    platforms: BOTH,
    async run({ page }) {
      const titles = ['E2E Purge one', 'E2E Purge two', 'E2E Purge three'];
      for (const title of titles) await newNote(page, title);
      await newNote(page, 'E2E Purge linker');
      await focusBodyEnd(page);
      await page.type('[[E2E Purge one]]');
      await page.waitFor(chipsAre(['E2E Purge one']), 'the link');
      await sleep(SAVE_MS);
      for (const title of titles) {
        await deleteNote(page, title);
        await page.waitFor(listLacks(title), `"${title}" gone from the list`);
      }
      await openTrash(page); // three, two, one

      await page.doubleClick('[aria-label="Delete E2E Purge three permanently…"]');
      await page.waitFor(`!!document.querySelector('[aria-label="Delete E2E Purge three forever"]')`, 'the confirmation');
      await sleep(300);
      expect(await page.evaluate<boolean>(trashHas('E2E Purge three')), 'a double-click on Delete… deleted the note');
      await page.click('.trash-list button', 'Cancel');
      // The row leaves between the clicks, so the second one lands on the row that took its place.
      const at = await page.center('[aria-label="Restore E2E Purge three"]');
      await page.clickAt(at, { clickCount: 1 });
      await page.waitFor(`!(${trashHas('E2E Purge three')})`, 'the first click restoring its note');
      await page.clickAt(at, { clickCount: 2 });
      await sleep(400);
      expect(await page.evaluate<boolean>(trashHas('E2E Purge two')), 'the second half of a double-click restored the next note');

      await page.click('[aria-label="Delete E2E Purge one permanently…"]');
      await page.click('[aria-label="Delete E2E Purge one forever"]');
      await page.waitFor(`!(${trashHas('E2E Purge one')}) && ${trashHas('E2E Purge two')}`, 'only that note gone from the Trash');
      await page.click('.trash button', 'Empty Trash');
      await page.click('.trash-empty .danger');
      await page.waitFor(`document.querySelector('.trash-none')?.textContent === 'The Trash is empty.'`, 'an empty Trash');
      await closeTrash(page);
      await reload(page);
      await selectNote(page, 'E2E Purge linker');
      await page.waitFor(chipsAre(['Missing note']), 'the chip of the note that is gone');
      expect(await page.evaluate<boolean>(listHas('E2E Purge three')), 'the restored note is not in the list');
      // New notes still save and search after a permanent delete (SQLite reuses the row ids).
      await newNote(page, 'E2E After purge', 'quokka');
      await sleep(SAVE_MS);
      await page.click('input.search');
      await page.type('quokka');
      await page.waitFor(listIsOnly('E2E After purge'), 'one search hit');
      await page.press('a', CTRL);
      await page.press('Backspace');
      await page.waitFor(`${LIST_COUNT} > 1`, 'the full list again');
    },
  },
  {
    id: 'F36',
    name: 'two tabs: typing in a note the other tab deleted permanently keeps the text, and the tab can still leave the note',
    platforms: ['browser'],
    async run(target) {
      const { page } = target;
      await newNote(page, 'E2E Purged open', 'start');
      await newNote(page, 'E2E Purged titled', 'start');
      await sleep(SAVE_MS);
      const second = await target.openSecondTab!();
      try {
        const tab = second.page;
        await waitReady(tab);
        await selectNote(tab, 'E2E Purged titled');
        const purge = async (title: string) => {
          await deleteNote(page, title);
          await openTrash(page);
          await page.click(`[aria-label="Delete ${title} permanently…"]`);
          await page.click(`[aria-label="Delete ${title} forever"]`);
          await page.waitFor(`!(${trashHas(title)})`, `"${title}" deleted permanently`);
          await closeTrash(page);
        };
        await purge('E2E Purged titled');
        await tab.click('.editor-pane .title-input');
        await tab.type('!');
        await tab.waitFor(`document.querySelector('.toast-error')?.textContent.includes('permanently deleted')`, 'the notice about the title');
        await selectNote(tab, 'E2E Purged open'); // not stuck

        await purge('E2E Purged open');
        await focusBodyEnd(tab);
        await tab.type(' more');
        await tab.waitFor(`document.querySelector('.toast-error')?.textContent.includes('is kept as a note')`, 'the notice about the text');
        // That save refreshes this tab's list: the stale row goes, and the rows below it move up.
        await tab.waitFor(listLacks('E2E Purged titled'), 'the refreshed list');
        await selectNote(tab, 'E2E Purge linker');
      } finally {
        await second.close();
      }
      await reload(page);
      await selectNote(page, 'E2E Purged open');
      await page.waitFor(`document.querySelector('${EDITOR}')?.textContent === 'start more'`, 'the note, with the text typed after the delete');
      expect(await page.evaluate<boolean>(listLacks('E2E Purged titled')), 'a title edit brought a purged note back');
    },
    needs: ['F35'],
  },
  {
    id: 'F37',
    name: 'a long list: only the rows in view are drawn, every row is reached by scrolling and by Tab or Shift+Tab, one at a time or many at once, from wherever it is scrolled; the focused row stays, a search shows its hit',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Long list bottom', 'the oldest of many');
      await sleep(SAVE_MS);
      const start = await page.evaluate<number>(LIST_COUNT);
      for (let i = 1; i <= 50; i++) {
        await page.click('button', '+ Note');
        await page.waitFor(`${LIST_COUNT} === ${start + i}`, `${i} more notes`);
      }
      const total = start + 50;
      const drawn = () => page.count('.entity-list li');
      const inList = await page.evaluate<number>(`Math.ceil(document.querySelector('.entity-list').clientHeight / document.querySelector('.entity-list li').offsetHeight)`);
      // In view, 8 beyond each edge, and a row focused elsewhere with 8 on each side (decision #108).
      expect((await drawn()) <= inList + 2 + 16 + 17 && (await drawn()) < total, `${await drawn()} of ${total} rows are drawn for a list that shows ${inList}`);
      const names = await page.evaluate<string[]>(listNames);
      expect(names.length === total, `scrolling reached ${names.length} of ${total} rows`);

      // By Tab: a row, its pin, its Move to folder… and its × each take one. Row 0: the focus is outside the list.
      const focused = () => page.evaluate<{ row: number; part: string; inView: boolean }>(`(() => {
        const row = document.activeElement.closest('.entity-list li');
        const list = document.querySelector('.entity-list').getBoundingClientRect();
        const r = row?.getBoundingClientRect();
        const part = document.activeElement.classList.contains('icon-button') ? '×' : document.activeElement.classList.contains('pin-button') ? 'pin' : 'row';
        return { row: Number(row?.getAttribute('aria-posinset') ?? 0), part, inView: !!r && r.top >= list.top - 1 && r.bottom <= list.bottom + 1 };
      })()`);
      const reaches = (keys: string, row: number, part: string) =>
        eventually(focused, (f) => f.row === row && f.part === part && f.inView, (f) => `${keys} reached ${JSON.stringify(f)}, not row ${row}'s ${part}`);
      const fromTop = (part: string) =>
        page.evaluate(`(document.querySelector('.entity-list').scrollTop = 0, document.querySelector('.entity-list li ${part === '×' ? '.icon-button' : '.entity-row'}').focus())`);
      await fromTop('row');
      for (let i = 0; i < 108; i++) await page.press('Tab');
      const tabbed = await reaches('108 Tabs from row 1', 28, 'row');
      for (let i = 0; i < 108; i++) await page.press('Tab', SHIFT);
      await reaches('108 Shift+Tabs back', 1, 'row');
      // Many at once, as a held key sends them: none is lost, and none leaves the list early (I-20).
      await page.pressRapidly('Tab', 108);
      await reaches('108 Tabs at once', 28, 'row');
      await page.pressRapidly('Tab', 108, SHIFT);
      await reaches('108 Shift+Tabs at once', 1, 'row');
      // The focus on a row scrolled far away: Tab goes on to the next row, Shift+Tab back to the one before.
      await fromTop('×');
      await page.evaluate(`(document.querySelector('.entity-list').scrollTop = 1e7)`);
      await page.waitFor(`!!document.querySelector('.entity-list li[aria-posinset="${total}"]')`, 'the last row');
      await page.press('Tab');
      await reaches('Tab from row 1’s ×, scrolled to the end,', 2, 'row');
      await page.evaluate(`(document.querySelector('.entity-list').scrollTop = 1e7)`);
      await page.waitFor(`!!document.querySelector('.entity-list li[aria-posinset="${total}"]')`, 'the last row');
      await page.press('Tab', SHIFT);
      await reaches('Shift+Tab from row 2, scrolled to the end,', 1, '×');
      await page.evaluate(`document.querySelector('.entity-list').scrollTop = ${tabbed.row - 1} * document.querySelector('.entity-list li').offsetHeight`);
      await page.waitFor(`!!document.querySelector('.entity-list li[aria-posinset="${tabbed.row}"]')`, `row ${tabbed.row}`);
      await page.evaluate(`document.querySelector('.entity-list li[aria-posinset="${tabbed.row}"] .entity-row').focus()`);

      // Scrolled away, the row keeps the focus; the list ends with its last row at the bottom edge.
      await page.evaluate(`(document.querySelector('.entity-list').scrollTop = 1e7)`);
      await page.waitFor(`!!document.querySelector('.entity-list li[aria-posinset="${total}"]')`, 'the last row');
      expect((await focused()).row === tabbed.row, 'scrolling took the focus off the row');

      // The list gets much shorter while scrolled to its end.
      await page.click('input.search');
      await page.type('oldest of many');
      await page.waitFor(listIsOnly('E2E Long list bottom'), 'one search hit');
      await page.click('.entity-row', 'E2E Long list bottom');
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Long list bottom'`, 'the hit opened');
      await page.click('input.search');
      await page.press('a', CTRL);
      await page.press('Backspace');
      await page.waitFor(`${LIST_COUNT} === ${total}`, 'the full list again');

      // Another order shows its top, wherever the list was scrolled.
      const turn = async (from: string, to: string) => {
        await page.evaluate(`(document.querySelector('.entity-list').scrollTop = 1e7)`);
        await page.waitFor(`document.querySelector('.entity-list').scrollTop > 0`, 'the list scrolled');
        await page.click('.sort-row button', from);
        await page.waitFor(`document.querySelector('.sort-row button').textContent === '${to}' && document.querySelector('.entity-list').scrollTop === 0`, `the top of the list, ${to.toLowerCase()}`);
      };
      await turn('Newest first', 'Oldest first');
      // A new note is brought into view where the order puts it: at the end now.
      await page.click('button', '+ Note');
      await page.waitFor(`${LIST_COUNT} === ${total + 1}`, 'one more note');
      await page.waitFor(
        `(() => { const row = document.querySelector('.entity-list li.selected')?.getBoundingClientRect(), list = document.querySelector('.entity-list').getBoundingClientRect(); return !!row && row.top >= list.top && row.bottom <= list.bottom; })()`,
        'the new note in view',
      );
      await turn('Oldest first', 'Newest first');
    },
  },
  {
    id: 'F38',
    name: 'renaming a note with many links: no error while typing, and the Inspector keeps all its links and follows the name',
    platforms: BOTH,
    async run({ page }) {
      const LINKS = 60;
      await newNote(page, 'E2E Hub');
      await newNote(page, 'E2E Hub links');
      await focusBodyEnd(page);
      await page.type('[[E2E Hub]]');
      await page.waitFor(`document.querySelectorAll('${EDITOR} .relation-chip').length === 1`, 'the first chip');
      await sleep(SAVE_MS);
      // Pasted chips get links of their own: many backlinks without typing each one.
      await page.evaluate(`(() => {
        const { relationId, targetId } = document.querySelector('${EDITOR} .relation-chip').dataset;
        const chip = '<span data-type="relationLink" data-relation-id="' + relationId + '" data-target-id="' + targetId + '"></span>';
        const data = new DataTransfer();
        data.setData('text/html', '<p>' + (chip + ' ').repeat(${LINKS - 1}) + '</p>');
        document.querySelector(${JSON.stringify(EDITOR)}).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      })()`);
      await page.waitFor(`document.querySelectorAll('${EDITOR} .relation-chip').length === ${LINKS}`, `${LINKS} chips`);
      await sleep(SAVE_MS);

      await selectNote(page, 'E2E Hub');
      const links = `document.querySelector('.inspector-pane [aria-label="Binary links"] .count')?.textContent`;
      await page.waitFor(`${links} === '${LINKS}'`, `${LINKS} links in the Inspector`);
      // Each key saves the title. A save must never make the Inspector's reload, still running, fail.
      await page.evaluate(`(() => {
        window.__e2eToasts = [];
        window.__e2eToastWatch = new MutationObserver(() => {
          const text = document.querySelector('.toast-error span')?.textContent;
          if (text && !window.__e2eToasts.includes(text)) window.__e2eToasts.push(text);
        });
        window.__e2eToastWatch.observe(document.body, { childList: true, subtree: true, characterData: true });
      })()`);
      await page.click('.editor-pane .title-input');
      await page.press('End');
      for (const key of ' renamed while someone types at speed') {
        await page.type(key);
        await sleep(80);
      }
      await page.waitFor(
        `document.querySelector('.inspector-pane .inspected-name')?.textContent === 'E2E Hub renamed while someone types at speed' && ${links} === '${LINKS}'`,
        'the new name and every link in the Inspector',
      );
      const toasts = await page.evaluate<string[]>(`(window.__e2eToastWatch.disconnect(), window.__e2eToasts)`);
      expect(toasts.length === 0, `an error was shown while typing: ${toasts.join('; ')}`);
    },
  },
];
