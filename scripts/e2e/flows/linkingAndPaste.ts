// Unsaved reload recovery, link lifecycle, paste/copy, and block-link flows (F21–F31, F42, F43, F32, F33).

import { CTRL, SHIFT, sleep } from '../cdp';
import {
  BOTH,
  EDITOR,
  LIST_COUNT,
  SAVE_MS,
  blockIdExists,
  blockIdOf,
  busyDatabase,
  chipsAre,
  clickUndo,
  deleteNote,
  eventually,
  expect,
  focusBodyEnd,
  listHas,
  listLacks,
  listNames,
  newNote,
  paste,
  pickSuggestion,
  placeCaret,
  reload,
  rowCenter,
  selectAcross,
  selectNote,
  waitReady,
  type Flow,
} from './helpers';

export const linkingAndPasteFlows: Flow[] = [
  {
    id: 'F21',
    name: 'an edit cut off by an immediate refresh is kept',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Refresh');
      await sleep(SAVE_MS);
      await focusBodyEnd(page);
      await page.type('typed right before a refresh');
      await page.send('Page.reload'); // inside the 300 ms save delay
      await sleep(300);
      await waitReady(page);
      await selectNote(page, 'E2E Refresh');
      await page.waitFor(`document.querySelector(${JSON.stringify(EDITOR)})?.innerText.includes('typed right before a refresh')`, 'the edit after the refresh', 15_000);
    },
  },
  {
    id: 'F22',
    name: 'a web link in a note: a click edits it, Ctrl+click opens it once, outside the app',
    platforms: BOTH,
    async run(target) {
      const { page } = target;
      const url = 'https://example.com/axiomforge-e2e';
      const link = `${EDITOR} a[href="${url}"]`;
      await newNote(page, 'E2E Web link');
      await focusBodyEnd(page);
      await page.type(`Docs at ${url} `); // autolinked on the space
      await page.waitFor(`!!document.querySelector(${JSON.stringify(link)})`, 'the autolinked URL');
      await target.takeOpenedUrls(); // start from nothing opened

      await page.click(link);
      await sleep(800);
      expect((await target.takeOpenedUrls()).length === 0, 'a plain click opened the link');
      const caretInLink = await page.evaluate(`getSelection().anchorNode?.parentElement?.closest('a')?.getAttribute('href')`);
      expect(caretInLink === url, `a plain click did not put the cursor in the link (got ${String(caretInLink)})`);

      await page.click(link, undefined, { modifiers: CTRL });
      let opened: string[] = [];
      for (let i = 0; i < 20 && opened.length === 0; i++) {
        await sleep(250);
        opened = await target.takeOpenedUrls();
      }
      await sleep(800); // a second (duplicate) open would show up by now
      opened.push(...(await target.takeOpenedUrls()));
      expect(opened.length === 1 && opened[0].startsWith(url), `Ctrl+click should open ${url} once, opened: ${JSON.stringify(opened)}`);
      await waitReady(page); // the app itself stayed put
    },
  },

  {
    id: 'F23',
    name: "a link reads as its note's name: in an untitled note's name and in search; a rename follows",
    platforms: BOTH,
    async run({ page }) {
      const listed = async (search: string) => {
        await page.click('input.search');
        await page.press('a', CTRL);
        await page.type(search);
        await sleep(400);
        return page.evaluate<string[]>(listNames);
      };
      const clearSearch = async () => {
        await page.click('input.search');
        await page.press('a', CTRL);
        await page.press('Backspace');
      };

      await newNote(page, 'E2E Linked', 'the linked note');
      // An untitled note whose first line holds the link: its name reads the link as the note's name.
      const before = await page.evaluate<number>(LIST_COUNT);
      await page.click('button', '+ Note');
      await page.waitFor(`${LIST_COUNT} > ${before} && !!document.querySelector(${JSON.stringify(EDITOR)})`, 'the new note editor');
      await focusBodyEnd(page);
      await page.type('About [[E2E Linked');
      await pickSuggestion(page, 'E2E Linked');
      await page.type('today');
      await eventually(() => page.evaluate<boolean>(listHas('About E2E Linked today')), Boolean, () => 'the untitled note is not named by its link', 10_000);

      // Search finds the note by the linked note's name (the target matches too, by its own title).
      await eventually(() => listed('about e2e linked'), (names) => names.length === 1 && names[0] === 'About E2E Linked today', (names) => `search by the linked name found ${JSON.stringify(names)}`);
      await clearSearch();

      // Renaming the linked note renames the note that links to it, in the list and in search.
      await selectNote(page, 'E2E Linked');
      await page.click('.editor-pane .title-input');
      await page.press('a', CTRL);
      await page.type('E2E Renamed');
      await eventually(() => page.evaluate<boolean>(listHas('About E2E Renamed today')), Boolean, () => 'the linking note kept the old name', 10_000);
      await eventually(() => listed('about e2e renamed'), (names) => names.length === 1, (names) => `search by the new name found ${JSON.stringify(names)}`);
      expect((await listed('about e2e linked')).length === 0, 'search still finds the linking note by the old name');
      await clearSearch();

      await sleep(SAVE_MS);
      await reload(page);
      await eventually(() => page.evaluate<boolean>(listHas('About E2E Renamed today')), Boolean, () => 'the new name is gone after a reload', 10_000);
      await page.clickAt(await rowCenter(page, 'About E2E Renamed today')); // untitled: no title to wait for
      await page.waitFor(`[...document.querySelectorAll('${EDITOR} .relation-chip')].some((c) => c.textContent.includes('E2E Renamed'))`, 'the chip with the new name');
    },
  },

  {
    id: 'F24',
    name: '[[Note# links one block: the chip and the backlink name it; Ctrl+click opens the note at it',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Source Doc', 'intro line');
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('the cited block');
      await sleep(SAVE_MS);
      const blockId = await blockIdOf(page, 'the cited block');
      expect(blockId, 'the new block has no blockId');

      await newNote(page, 'E2E Citer');
      await focusBodyEnd(page);
      await page.type('cites [[E2E Source Doc#cited');
      await pickSuggestion(page, 'the cited block');
      const chip = `[...document.querySelectorAll('${EDITOR} .relation-chip')].find((c) => c.textContent.includes('E2E Source Doc › the cited block'))`;
      await page.waitFor(`!!${chip}`, 'the block chip');
      expect(await page.evaluate<string>(`${chip}.dataset.targetBlockId`) === blockId, 'the chip points at another block');

      // [[# links a block of this note. Its chip reads the block from the live document, so it is
      // whole (not broken) before the save that stores the block lands (300 ms debounce).
      await page.type('and [[#cites');
      await pickSuggestion(page, 'cites');
      await sleep(150);
      const selfChip = await page.evaluate<{ text: string; broken: boolean } | null>(`(() => {
        const c = [...document.querySelectorAll('${EDITOR} .relation-chip')].find((c) => c.textContent.startsWith('E2E Citer › cites'));
        return c ? { text: c.textContent, broken: c.classList.contains('broken') } : null;
      })()`);
      expect(selfChip && !selfChip.broken, `the self block chip right after picking: ${JSON.stringify(selfChip)}`);
      await sleep(SAVE_MS);

      await selectNote(page, 'E2E Source Doc');
      await page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes('to ¶ the cited block')`, 'the backlink naming the block');

      await selectNote(page, 'E2E Citer');
      await page.click(`${EDITOR} .relation-chip`, 'E2E Source Doc', { modifiers: CTRL });
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Source Doc'`, 'the target note opened');
      await page.waitFor(`document.querySelector('${EDITOR} .block-revealed')?.dataset.blockId === ${JSON.stringify(blockId)}`, 'the linked block highlighted');
      const caretIn = await page.evaluate<boolean>(`(() => {
        const block = document.querySelector('${EDITOR} [data-block-id="${blockId}"]');
        const sel = getSelection();
        return !!block && sel.rangeCount > 0 && block.contains(sel.anchorNode) && document.activeElement === document.querySelector('${EDITOR}');
      })()`);
      expect(caretIn, 'the cursor is not in the linked block');
    },
  },
  {
    id: 'F25',
    name: "Enter at a linked block's start keeps the link on its text; removing the block marks the link, Undo heals it",
    platforms: BOTH,
    needs: ['F24'],
    async run({ page }) {
      const inspector = (text: string) => `document.querySelector('.inspector-pane')?.innerText.includes(${JSON.stringify(text)})`;
      await selectNote(page, 'E2E Source Doc');
      const blockId = await blockIdOf(page, 'the cited block');
      await placeCaret(page, 'the cited block', 'start');
      await page.press('Enter');
      // The text kept its id; the new empty line above it has another.
      await eventually(
        () => page.evaluate<string[]>(`[...document.querySelectorAll('${EDITOR} p')].map((p) => (p.textContent || '∅') + '@' + (p.dataset.blockId === ${JSON.stringify(blockId)} ? 'linked' : 'other'))`),
        (lines) => JSON.stringify(lines) === JSON.stringify(['intro line@other', '∅@other', 'the cited block@linked']),
        (lines) => `after Enter at the block's start the lines were ${JSON.stringify(lines)}`,
      );
      await sleep(SAVE_MS);
      await page.waitFor(inspector('to ¶ the cited block'), 'the backlink still on the block');

      // Pause, or Ctrl+Z would also undo the Enter (edits under 500 ms apart are one undo step).
      await selectAcross(page, 'intro line', 'the cited block');
      await page.press('Backspace');
      await page.waitFor(`!(${blockIdExists(blockId)})`, 'the block removed');
      await page.waitFor(inspector('to ¶ missing block'), 'the backlink marking the block missing');
      await page.press('z', CTRL);
      await page.waitFor(blockIdExists(blockId), 'the block back after Ctrl+Z');
      await page.waitFor(inspector('to ¶ the cited block'), 'the backlink healed');
      await sleep(SAVE_MS);

      await selectNote(page, 'E2E Citer');
      await page.waitFor(
        `[...document.querySelectorAll('${EDITOR} .relation-chip')].some((c) => c.textContent.includes('E2E Source Doc › the cited block') && !c.classList.contains('broken'))`,
        'the chip still naming the block',
      );

      // Removed for good: the chip is marked, and opening it says the block is gone.
      await selectNote(page, 'E2E Source Doc');
      await selectAcross(page, 'intro line', 'the cited block');
      await page.press('Backspace');
      await sleep(SAVE_MS);
      await selectNote(page, 'E2E Citer');
      await page.waitFor(
        `[...document.querySelectorAll('${EDITOR} .relation-chip.broken')].some((c) => c.textContent.includes('E2E Source Doc › missing block'))`,
        'the chip marked: block missing',
      );
      await page.click(`${EDITOR} .relation-chip`, 'E2E Source Doc', { modifiers: CTRL });
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Source Doc'`, 'the target note opened');
      await page.waitFor(`document.querySelector('.toast-error')?.innerText.includes('no longer in this note')`, 'the missing block explained');
      await page.click('.toast-error button', 'Dismiss');
    },
  },

  {
    id: 'F26',
    name: 'typing ]] completes a link: an existing note by name, a new one, or the one block that matches; Ctrl+Z gives the text back, apart from what is typed right after; not after Esc',
    platforms: BOTH,
    needs: ['F10'],
    async run({ page }) {
      await newNote(page, 'E2E Closer');
      await focusBodyEnd(page);
      // Typed straight on, as a user does: the link completes while "and more" is being typed.
      await page.type('see [[e2e beta]] and more');
      await page.waitFor(chipsAre(['E2E Beta']), 'the chip for E2E Beta');
      await eventually(
        () => page.evaluate<string>(`document.querySelector('${EDITOR} p').textContent`),
        (text) => text === 'see E2E Beta and more',
        (text) => `after "see [[e2e beta]] and more" the line read "${text}"`,
      );

      await page.type(' [[E2E Closed New]]');
      await page.waitFor(chipsAre(['E2E Beta', 'E2E Closed New']), 'the chip for the new note');
      await page.waitFor(listHas('E2E Closed New'), 'the new note in the list');
      await sleep(SAVE_MS);
      await page.press('z', CTRL);
      await page.waitFor(chipsAre(['E2E Beta']), 'the second chip undone');
      await page.waitFor(`document.querySelector('${EDITOR} p').textContent.endsWith('[[E2E Closed New]]')`, 'the typed text back after Ctrl+Z');

      // The menu stays shut on the text Ctrl+Z gave back, so Enter makes a line, not the link again;
      // also after the cursor moves (selection updates follow an undo with real input: R15).
      await sleep(300);
      await page.press('ArrowLeft');
      await page.press('ArrowRight');
      await sleep(300);
      expect(!(await page.evaluate<boolean>(`!!document.querySelector('.suggestion-menu')`)), 'the link menu reopened after Ctrl+Z');
      await page.press('Enter');
      await page.waitFor(`document.querySelectorAll('${EDITOR} p').length === 2`, 'a new line after Enter');
      expect(await page.evaluate<boolean>(chipsAre(['E2E Beta'])), 'Enter after Ctrl+Z linked the text again');

      // Esc leaves the brackets as text: typing ]] after it links nothing.
      await page.type('plain [[E2E Beta');
      await page.waitFor(`!!document.querySelector('.suggestion-item.active')`, 'the link menu');
      await page.press('Escape');
      await page.type(']] kept');
      await sleep(SAVE_MS);
      const lines = await page.evaluate<string[]>(`[...document.querySelectorAll('${EDITOR} p')].map((p) => p.textContent)`);
      expect(lines.at(-1) === 'plain [[E2E Beta]] kept', `after Esc the line read ${JSON.stringify(lines.at(-1))}`);
      expect(await page.evaluate<boolean>(chipsAre(['E2E Beta'])), 'a chip was made after Esc');

      // A block of this note: the line being typed holds the query too, but it isn't counted.
      await page.press('Enter');
      await page.type('closing target line');
      await page.press('Enter');
      await page.type('[[#closing target]]');
      await page.waitFor(chipsAre(['E2E Beta', 'E2E Closer › closing target line']), 'the block chip from [[#…]]');

      // Typed at once after the link: a step of its own, however fast, both ways.
      await page.press('Enter');
      const last = () => page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} p')].at(-1).textContent`);
      const reads = (want: string, when: string) => eventually(last, (l) => l === want, (l) => `${when}: “${l}”, not “${want}”`);
      await page.type('now [[E2E Beta]]');
      await page.waitFor(chipsAre(['E2E Beta', 'E2E Closer › closing target line', 'E2E Beta']), 'the last chip');
      await page.type('x');
      await reads('now E2E Betax', 'typed right after the link');
      await page.press('z', CTRL);
      await reads('now E2E Beta', 'Ctrl+Z after typing right after a completed link');
      await page.press('z', CTRL);
      await reads('now [[E2E Beta]]', 'a second Ctrl+Z');
      await page.press('y', CTRL);
      await reads('now E2E Beta', 'Ctrl+Y');
      await page.press('y', CTRL);
      await reads('now E2E Betax', 'a second Ctrl+Y');
    },
  },
  {
    id: 'F27',
    name: '[[Note|label]] shows the label on the chip, links the note, and the label is the note’s text',
    platforms: BOTH,
    needs: ['F10'],
    async run({ page }) {
      await newNote(page, 'E2E Labeller');
      await focusBodyEnd(page);
      await page.type('cite [[E2E Beta|the second letter]] and ');
      await page.waitFor(chipsAre(['the second letter']), 'the labelled chip (typed ]])');
      await page.type('[[E2E Beta|via menu');
      await pickSuggestion(page, 'E2E Beta');
      await page.waitFor(chipsAre(['the second letter', 'via menu']), 'the labelled chip (picked)');
      const title = await page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} .relation-chip')][0].title`);
      expect(title.includes('Links to “E2E Beta”'), `the chip's tooltip doesn't name its note: ${title}`);
      await sleep(SAVE_MS);

      await selectNote(page, 'E2E Beta');
      await page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes('E2E Labeller')`, 'the backlink from the labelled link');
      await page.click('.list-pane input.search');
      await page.type('second letter');
      // The filtered list, not just a list holding the note: the full list holds it too, and a check
      // that can't tell them apart let F28 start while this search was still landing (2026-12-07).
      await page.waitFor(`${listNames}.then((names) => names.includes('E2E Labeller') && !names.includes('E2E Gamma'))`, 'the note found by its label, and only notes that match');
      await page.press('a', CTRL);
      await page.press('Backspace');
      await page.waitFor(listHas('E2E Gamma'), 'the full list again');
    },
  },
  {
    id: 'F28',
    name: 'a chip by keyboard: ← selects it, Enter inspects it, Ctrl+Enter opens its note',
    platforms: BOTH,
    needs: ['F10'],
    async run({ page }) {
      await selectNote(page, 'E2E Gamma');
      await focusBodyEnd(page); // "see [chip] |": the space after the chip, then the chip
      await page.press('ArrowLeft');
      await page.press('ArrowLeft');
      await page.waitFor(`!!document.querySelector('${EDITOR} .relation-chip.is-selected')`, 'the chip selected by ←');
      const before = await page.evaluate<string>(`document.querySelector('${EDITOR}').innerHTML`);
      await page.press('Enter');
      await page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes('+ Add node')`, 'the link in the Inspector');
      const after = await page.evaluate<string>(`document.querySelector('${EDITOR}').innerHTML`);
      expect(after === before, 'Enter on the chip changed the note');
      await page.press('Enter', CTRL);
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Beta'`, 'the target note opened by Ctrl+Enter');
    },
  },
  {
    id: 'F29',
    name: 'an input method’s full-width brackets (【【 … 】】) type a link',
    platforms: BOTH,
    needs: ['F10'],
    async run({ page }) {
      await newNote(page, 'E2E Fullwidth');
      await focusBodyEnd(page);
      await page.type('见 ');
      await page.commit('【', '【'); // as Microsoft Pinyin commits `[` with Chinese punctuation
      await page.waitFor(`document.querySelector('${EDITOR} p').textContent === '见 [[]]'`, 'the brackets as [[ ]]');
      await page.waitFor(`!!document.querySelector('.suggestion-menu')`, 'the link menu');
      await page.type('E2E Beta');
      await page.commit('】', '】');
      await page.waitFor(chipsAre(['E2E Beta']), 'the chip');
      await page.commit('【'); // a single one is just a bracket
      await sleep(300);
      const text = await page.evaluate<string>(`document.querySelector('${EDITOR} p').textContent`);
      expect(text === '见 E2E Beta【', `a single 【 should stay as typed, the line read "${text}"`);
    },
  },

  {
    id: 'F30',
    name: 'two tabs on one note: a save from the tab that missed the other’s save keeps both versions, with what is typed while the copy is saved',
    platforms: ['browser'],
    async run(target) {
      const { page } = target;
      await newNote(page, 'E2E Twin tabs', 'start');
      await sleep(SAVE_MS);
      const second = await target.openSecondTab!();
      try {
        const tab = second.page;
        await waitReady(tab);
        await selectNote(tab, 'E2E Twin tabs');
        await tab.waitFor(`document.querySelector('${EDITOR}')?.textContent === 'start'`, 'the note in the second tab');

        await focusBodyEnd(page);
        await page.type(' A');
        await sleep(SAVE_MS); // saved from the first tab
        await focusBodyEnd(tab);
        // The first tab holds the database, so what follows is typed while the stale save waits, then
        // while the copy's next write does.
        await busyDatabase(tab, page, 3000);
        await tab.type(' B'); // the second tab still shows "start"
        await sleep(SAVE_MS);
        await tab.type(' X');
        await busyDatabase(tab, page, 3000); // begins once the stale save has landed, ahead of that write
        await tab.type(' Y');
        await tab.waitFor(
          `document.querySelector('.toast-error')?.textContent.includes('E2E Twin tabs (conflict copy)')`,
          'the notice naming the conflict copy',
        );
        await tab.waitFor(`document.querySelector('${EDITOR}')?.textContent === 'start A'`, 'the second tab showing the saved note');
        await tab.waitFor(listHas('E2E Twin tabs (conflict copy)'), 'the copy in the list');
        // Typing on in the second tab now builds on the saved note, and saves in place.
        await focusBodyEnd(tab);
        await tab.type(' C');
        await sleep(SAVE_MS);
      } finally {
        await second.close();
      }
      await reload(page);
      await selectNote(page, 'E2E Twin tabs');
      await page.waitFor(`document.querySelector('${EDITOR}')?.textContent === 'start A C'`, 'the note: the first tab’s save, then the second tab’s later edit');
      await selectNote(page, 'E2E Twin tabs (conflict copy)');
      await page.waitFor(`document.querySelector('${EDITOR}')?.textContent === 'start B X Y'`, 'the copy: the second tab’s version, all of it');
    },
  },
  {
    id: 'F31',
    name: 'pasting two lines of plain text into a code block keeps them in it',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Code paste');
      await focusBodyEnd(page);
      await page.type('/code');
      await pickSuggestion(page, 'Code block');
      await page.waitFor(`!!document.querySelector('${EDITOR} pre')`, 'the code block');
      await page.type('x = 1');
      const failed = await page.evaluate<string>(`(() => {
        const errors = [];
        const onError = (e) => errors.push(String(e.message ?? e));
        window.addEventListener('error', onError);
        const data = new DataTransfer();
        data.setData('text/plain', 'first line\\nsecond line');
        document.querySelector(${JSON.stringify(EDITOR)}).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        window.removeEventListener('error', onError);
        return errors.join('; ');
      })()`);
      expect(!failed, `the paste threw: ${failed}`);
      await page.waitFor(`document.querySelector('${EDITOR} pre')?.textContent === 'x = 1first line\\nsecond line'`, 'both lines in the code block');
      expect((await page.count(`${EDITOR} pre`)) === 1, 'the paste split the code block');
    },
  },
  {
    id: 'F42',
    name: 'pasted Markdown becomes headings, lists and links, in one undo step; inside a line, with Ctrl+Shift+V or with HTML beside it, it does not',
    platforms: BOTH,
    async run({ page }) {
      const html = () => page.evaluate<string>(`document.querySelector(${JSON.stringify(EDITOR)}).innerHTML`);
      const text = () => page.evaluate<string>(`document.querySelector(${JSON.stringify(EDITOR)}).innerText.trim()`);
      const markdown = '## Plan\n\n- first \\*\n- [ ] do [it](https://example.com/x)\n\n1. one\n2. two';
      await newNote(page, 'E2E Paste');
      await focusBodyEnd(page);
      await paste(page, { 'text/plain': markdown });
      const made = await eventually(html, (h) => h.includes('<h2') && h.includes('data-type="taskList"') && h.includes('<ol') && h.includes('href="https://example.com/x"'), (h) => `pasted: ${h}`);
      expect(!made.includes('## ') && (await text()).includes('first *'), `pasted: ${await text()}`);
      await page.press('z', CTRL);
      await eventually(text, (t) => t === '', (t) => `after Ctrl+Z: ${JSON.stringify(t)}`);

      await page.type('a ');
      await paste(page, { 'text/plain': '1. x' });
      await paste(page, { 'text/plain': ' [site](https://example.com/y)' });
      await eventually(html, (h) => h.includes('href="https://example.com/y"') && !h.includes('<ol'), (h) => `one line into a line: ${h}`);
      expect((await text()) === 'a 1. x site', `one line into a line reads ${JSON.stringify(await text())}`);

      await page.press('a', CTRL);
      await paste(page, { 'text/plain': '# raw', 'text/html': '<p>from <b>HTML</b></p>' });
      await eventually(text, (t) => t === 'from HTML', (t) => `with HTML beside it: ${JSON.stringify(t)}`);
      await page.press('a', CTRL);
      await paste(page, { 'text/plain': '# Source', 'text/html': '<div><span># Source</span></div>', 'vscode-editor-data': '{"mode":"markdown"}' });
      await eventually(html, (h) => h.includes('<h1') && h.includes('Source') && !h.includes('# Source'), (h) => `copied in VS Code: ${h}`);

      // Ctrl+Shift+V: the page sees Shift held when the paste comes.
      await page.press('a', CTRL);
      await page.press('Backspace');
      await page.press('Backspace');
      const shift = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 };
      await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...shift, modifiers: CTRL | SHIFT });
      await paste(page, { 'text/plain': '1. **as** it is' });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...shift });
      await eventually(text, (t) => t.endsWith('1. **as** it is'), (t) => `with Ctrl+Shift+V: ${JSON.stringify(t)}`);
      await sleep(SAVE_MS);
      await reload(page);
      await selectNote(page, 'E2E Paste');
      await eventually(text, (t) => t.endsWith('1. **as** it is'), (t) => `after a reload: ${JSON.stringify(t)}`);
    },
  },
  {
    id: 'F43',
    name: 'bare links (inline or explicit) stay out of All and show as "Alpha → Beta" in Relations, following renames',
    platforms: BOTH,
    async run({ page }) {
      const filter = (name: string) => page.click('[aria-label="Filter by kind"] button', name);
      /** The rows under Relations, then under All, once each list has settled. */
      const counts = async () => {
        const read = async (name: string) => {
          await filter(name);
          await sleep(400);
          return page.evaluate<number>(LIST_COUNT);
        };
        return { relations: await read('Relations'), all: await read('All') };
      };
      await newNote(page, 'E2E Plain target');
      await newNote(page, 'E2E Plain host');
      const before = await counts();
      await focusBodyEnd(page);
      await page.type('[[E2E Plain target');
      await pickSuggestion(page, 'E2E Plain target');
      await sleep(SAVE_MS);
      const linked = await eventually(counts, (c) => c.relations === before.relations + 1, (c) => `Relations went from ${before.relations} to ${c.relations} rows`);
      expect(linked.all === before.all, `the link took All from ${before.all} to ${linked.all} rows`);

      await filter('Relations');
      await page.waitFor(listHas('E2E Plain host → E2E Plain target'), 'the bare link named from its ends under Relations');
      // Dragging an inferred row hands over the store summary ("Untitled Relation"), never the displayed arrow name.
      const dragged = await page.evaluate<{ text: string; name: string }>(`(() => {
        const btn = [...document.querySelectorAll('.entity-row')].find((b) => b.querySelector('.entity-name')?.textContent === 'E2E Plain host → E2E Plain target');
        const dt = new DataTransfer();
        btn.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
        const raw = dt.getData('application/x-axiomforge-entity');
        return { text: dt.getData('text/plain'), name: raw ? JSON.parse(raw).name : '' };
      })()`);
      expect(dragged.text === 'Untitled Relation' && dragged.name === 'Untitled Relation', `dragged bare link carried ${JSON.stringify(dragged)}`);
      await filter('All');

      await page.click(`${EDITOR} .relation-chip`, 'E2E Plain target');
      await page.waitFor(`!!document.querySelector('.inspector-pane .title-input')`, 'the link in the Inspector');
      await page.waitFor(
        `(() => { const el = document.querySelector('.inspector-pane .title-input'); return el?.value === '' && el?.placeholder === 'E2E Plain host → E2E Plain target'; })()`,
        'empty title input with link-name placeholder in Inspector',
      );
      await page.click('.inspector-pane .title-input');
      await page.type('E2E plainly supports');
      await page.waitFor(listHas('E2E plainly supports'), 'the titled link under All');

      // Clearing the title leaves an explicit bare link: it leaves All again and shows its ends in Relations.
      await page.click('.inspector-pane .title-input');
      await page.press('a', CTRL);
      await page.press('Backspace');
      await sleep(SAVE_MS);
      const stripped = await eventually(counts, (c) => c.all === before.all, (c) => `explicit bare link stayed in All (${c.all} vs ${before.all})`);
      expect(stripped.relations === before.relations + 1, `Relations changed from ${before.relations + 1} to ${stripped.relations}`);

      // Renaming a note updates the visible relation row in Relations at once without switching tabs.
      await filter('Relations');
      await page.waitFor(listHas('E2E Plain host → E2E Plain target'), 'explicit bare link named from its ends');
      await page.click('.editor-pane .title-input');
      await page.press('a', CTRL);
      await page.type('E2E Plain renamed');
      await page.waitFor(listHas('E2E Plain renamed → E2E Plain target'), 'relation row updated live after rename');

      // Leaving Relations drops held names: renaming while on Notes never flashes the stale name on return.
      await filter('Notes');
      await sleep(200);
      await page.click('.editor-pane .title-input');
      await page.press('a', CTRL);
      await page.type('E2E Plain fresh');
      await sleep(SAVE_MS);
      await page.evaluate(`(() => {
        window.__seenRelNames = [];
        const ul = document.querySelector('.entity-list ul');
        const record = () => { for (const el of ul.querySelectorAll('.entity-name')) window.__seenRelNames.push(el.textContent); };
        window.__relObs = new MutationObserver(record);
        window.__relObs.observe(ul, { childList: true, subtree: true, characterData: true });
      })()`);
      await filter('Relations');
      await page.waitFor(listHas('E2E Plain fresh → E2E Plain target'), 'fresh relation name after returning from Notes');
      const seen = await page.evaluate<string[]>(`(() => { window.__relObs?.disconnect(); return window.__seenRelNames; })()`);
      expect(!seen.includes('E2E Plain renamed → E2E Plain target'), `stale cached name flashed on return: ${JSON.stringify(seen)}`);

      // Re-title it for the reload check, and verify "+ Relation" stays in All as Untitled Relation after reload too.
      await filter('All');
      await page.click(`${EDITOR} .relation-chip`, 'E2E Plain target');
      await page.waitFor(`!!document.querySelector('.inspector-pane .title-input')`, 'the link in the Inspector again');
      await page.click('.inspector-pane .title-input');
      await page.type('E2E plainly supports');
      await page.waitFor(listHas('E2E plainly supports'), 're-titled link under All');
      await page.click('button', '+ Relation');
      await eventually(() => page.evaluate<number>(LIST_COUNT), (n) => n === before.all + 2, (n) => `a new relation: ${n} rows under All, not ${before.all + 2}`);
      await page.waitFor(listHas('Untitled Relation'), 'empty + Relation stays Untitled Relation in All');
      await reload(page);
      await page.waitFor(listHas('E2E plainly supports'), 'the titled link after a reload');
      await page.waitFor(listHas('Untitled Relation'), 'empty + Relation in All after a reload');
    },
  },
  {
    id: 'F32',
    name: '[[Note#text]] with two blocks of that text: ]] leaves the menu open, and the pick links the chosen block',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Two todos');
      await focusBodyEnd(page);
      await page.type('TODO');
      await page.press('Enter');
      await page.type('TODO');
      await sleep(SAVE_MS);
      const second = await page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} p')][1].dataset.blockId ?? ''`);
      expect(second, 'the second TODO line has no block id');

      await newNote(page, 'E2E Todo linker');
      await focusBodyEnd(page);
      await page.type('[[E2E Two todos#TODO]]');
      await sleep(400);
      expect((await page.count(`${EDITOR} .relation-chip`)) === 0, ']] linked one of two identical blocks');
      await page.waitFor(`document.querySelectorAll('.suggestion-item').length >= 2`, 'both blocks in the menu');
      await page.press('ArrowDown');
      await pickSuggestion(page, 'TODO');
      await page.waitFor(`document.querySelector('${EDITOR} .relation-chip')?.dataset.targetBlockId === ${JSON.stringify(second)}`, 'the chip on the second TODO');
    },
  },
  {
    id: 'F33',
    name: 'Inspector: + Add node keeps a picked block; removing a deleted member, then Undo, puts it back',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Spoke', 'spoke claim');
      await newNote(page, 'E2E Spoke gone');
      await newNote(page, 'E2E Hub');
      await focusBodyEnd(page);
      await page.type('[[E2E Spoke]]');
      await page.waitFor(chipsAre(['E2E Spoke']), 'the chip');
      await sleep(SAVE_MS);
      const inspectLink = async () => {
        await page.click(`${EDITOR} .relation-chip`, 'E2E Spoke');
        // The editor above the members can arrive after them and move what is about to be clicked.
        await page.waitFor(`!!document.querySelector('.inspector-editor .ProseMirror')`, 'the link in the Inspector, with its editor');
      };
      const addNode = async (query: string, item: string) => {
        await page.click('[aria-label="Node to add"]');
        await page.type(query);
        await pickSuggestion(page, item);
        const count = await page.count('.inspector-pane .member-row');
        await page.click('.add-member button[type="submit"]');
        await page.waitFor(`document.querySelectorAll('.inspector-pane .member-row').length === ${count + 1}`, `"${item}" added`).catch(async (error: Error) => {
          // This wait has timed out once on desktop, cause unknown (bug-record.md): say what was on screen.
          const seen = await page
            .evaluate<string>(`(() => {
              const field = document.querySelector('[aria-label="Node to add"]');
              const button = document.querySelector('.add-member button[type="submit"]');
              const box = button?.getBoundingClientRect();
              const top = box && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
              return JSON.stringify({
                rowsBefore: ${count},
                rows: [...document.querySelectorAll('.inspector-pane .member-row')].map((r) => r.textContent),
                field: field?.value,
                menuOpen: field?.getAttribute('aria-expanded'),
                button: button ? { disabled: button.disabled, box: [box.x, box.y, box.width, box.height], coveredBy: top === button ? null : (top?.outerHTML.slice(0, 200) ?? 'outside the window') } : null,
                focused: [document.activeElement?.tagName, document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.className],
                toasts: [...document.querySelectorAll('.toast, .toast-error')].map((t) => t.textContent),
              });
            })()`)
            .catch((e: unknown) => `could not be read: ${String(e)}`);
          throw new Error(`${error.message}\n      the Inspector then: ${seen}`);
        });
      };
      const memberNames = `[...document.querySelectorAll('.inspector-pane .member-row .member-name')].map((b) => b.textContent.trim())`;
      await inspectLink();
      await addNode('E2E Spoke#spoke', 'spoke claim');
      await page.waitFor(`${memberNames}.includes('E2E Spoke › spoke claim')`, 'the member named by its block');

      // A name entered before the picker's list has loaded: it must not offer to create a note that
      // exists (a slow CI run picked that and made a second one). The whole name lands in the tick the
      // picker opens, so every speed gets there; everything the menu ever shows is recorded.
      const offered = await page.evaluate<string[]>(`(async () => {
        const input = document.querySelector('[aria-label="Node to add"]');
        const seen = new Set();
        const watch = new MutationObserver(() => {
          for (const e of document.querySelectorAll('.node-picker-menu .suggestion-title')) seen.add(e.textContent);
        });
        watch.observe(document.querySelector('.node-picker'), { childList: true, subtree: true, characterData: true });
        input.blur();
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'E2E Spoke gone');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        for (let i = 0; i < 100 && !seen.has('E2E Spoke gone'); i++) await new Promise((resolve) => setTimeout(resolve, 50));
        watch.disconnect();
        return [...seen];
      })()`);
      expect(offered.includes('E2E Spoke gone'), `the node picker never offered the note, only: ${offered.join(', ')}`);
      expect(!offered.some((title) => title.startsWith('Create')), `the node picker offered to create a note that exists: ${offered.join(', ')}`);
      await page.press('Enter');
      await page.click('.add-member button[type="submit"]');
      await page.waitFor(`${memberNames}.includes('E2E Spoke gone')`, '"E2E Spoke gone" added');

      // Delete that member's note (the Inspector stays on the relation), then remove it from the
      // relation and undo. Not by selecting the note again: that clears the Inspector's focus once its
      // pending saves are flushed, which can land after a chip click and undo it (seen on desktop).
      await deleteNote(page, 'E2E Spoke gone');
      await page.waitFor(listLacks('E2E Spoke gone'), 'the note deleted');
      const deletedRow = `[...document.querySelectorAll('.inspector-pane .member-row')].find((r) => r.textContent.includes('E2E Spoke gone'))`;
      await page.waitFor(`!!${deletedRow}?.querySelector('.badge-deleted')`, 'the deleted member marked');
      await page.click(`.inspector-pane [aria-label="Remove E2E Spoke gone"]`);
      await page.waitFor(`!${deletedRow}`, 'the member removed');
      await clickUndo(page);
      await page.waitFor(`!!${deletedRow}?.querySelector('.badge-deleted')`, 'the member back, still deleted');
      expect(!(await page.evaluate<boolean>(`!!document.querySelector('.toast-error')?.textContent.includes('deleted')`)), 'Undo reported an error');
      expect(await page.evaluate<boolean>(listLacks('E2E Spoke gone')), 'Undo brought the deleted note back');

      // The block member opens its note at that block.
      await page.click('.inspector-pane .member-name', 'E2E Spoke › spoke claim');
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Spoke'`, 'the member’s note opened');
    },
  },
];
