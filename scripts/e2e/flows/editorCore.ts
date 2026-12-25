// Core note creation, search/filter, editing, pin/delete/undo, and block operations (F02–F09).

import { CTRL, SHIFT, sleep } from '../cdp';
import {
  BOTH,
  EDITOR,
  LIST_COUNT,
  SAVE_MS,
  clickUndo,
  deleteNote,
  eventually,
  focusBodyEnd,
  listHas,
  listIsOnly,
  listLacks,
  newNote,
  pickSuggestion,
  reload,
  selectNote,
  type Flow,
} from './helpers';

export const editorCoreFlows: Flow[] = [
  {
    id: 'F02',
    name: 'create a note; title and body save and survive a reload',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Alpha', 'Alpha body text');
      await sleep(SAVE_MS);
      await reload(page);
      await eventually(() => page.evaluate<boolean>(listHas('E2E Alpha')), Boolean, () => 'the note is not in the list after a reload', 10_000);
      await selectNote(page, 'E2E Alpha');
      await page.waitFor(`document.querySelector(${JSON.stringify(EDITOR)})?.innerText.includes('Alpha body text')`, 'the saved body');
    },
  },
  {
    id: 'F03',
    name: 'search and kind filter narrow the list, with one or two characters and through an input method too',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Searchable', 'zebra crossing 知识库');
      await sleep(SAVE_MS);
      const clear = async () => {
        await page.press('a', CTRL);
        await page.press('Backspace');
        await page.waitFor(`${LIST_COUNT} > 1`, 'the full list again');
      };
      await page.click('input.search');
      await page.type('zebra');
      await page.waitFor(listIsOnly('E2E Searchable'), 'one search hit');
      await clear();
      // Most Chinese words are two characters, which the desktop store looks up in an index of their own.
      for (const term of ['知识', '库', '识库 zebra']) {
        await page.type(term);
        await page.waitFor(listIsOnly('E2E Searchable'), `one search hit for ${term}`);
        await clear();
      }
      await page.type('识知');
      await page.waitFor(`${LIST_COUNT} === 0`, 'no hit for characters that are never side by side in this order');
      await clear();
      // An input method: what is being composed (pinyin) is in the box, then the word replaces it.
      for (const text of ['zh', 'zhi', 'zhishi']) {
        await page.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      }
      const box = `document.querySelector('input.search').value`;
      await page.waitFor(`${box} === 'zhishi'`, 'the composition kept in the search box');
      await page.send('Input.insertText', { text: '知识' });
      await page.waitFor(`${box} === '知识'`, 'the composed word alone in the search box');
      await page.waitFor(listIsOnly('E2E Searchable'), 'one search hit for a composed word');
      await clear();
      await page.click('[aria-label="Filter by kind"] button', 'Relations');
      await page.waitFor(`![...document.querySelectorAll('.entity-row .kind')].some((k) => k.textContent === 'note')`, 'relations only');
      await page.click('[aria-label="Filter by kind"] button', 'All');
    },
  },
  {
    id: 'F04',
    name: 'delete a note, then Undo brings it back',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Doomed');
      await deleteNote(page, 'E2E Doomed');
      await page.waitFor(listLacks('E2E Doomed'), 'the note gone from the list');
      await clickUndo(page);
      await page.waitFor(listHas('E2E Doomed'), 'the note back after Undo');
    },
  },
  {
    id: 'F05',
    name: 'slash commands: heading and to-do list',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Slash');
      await focusBodyEnd(page);
      await page.type('/h1');
      await pickSuggestion(page, 'Heading 1');
      await page.type('Big heading');
      await page.press('Enter');
      await page.type('/todo');
      await pickSuggestion(page, 'To-do');
      await page.type('Task one');
      await eventually(() => page.text(`${EDITOR} h1`), (t) => t.includes('Big heading'), () => 'no heading');
      await eventually(() => page.count(`${EDITOR} ul[data-type="taskList"] li`), Boolean, () => 'no to-do item');
    },
  },
  {
    id: 'F06',
    name: 'Markdown shortcuts: "# " heading, "- " list',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Markdown');
      await focusBodyEnd(page);
      await page.type('## Sub heading');
      await page.press('Enter');
      await page.type('- bullet item');
      await eventually(() => page.text(`${EDITOR} h2`), (t) => t.includes('Sub heading'), () => 'no h2');
      await eventually(() => page.text(`${EDITOR} ul li`), (t) => t.includes('bullet item'), () => 'no bullet');
    },
  },
  {
    id: 'F07',
    name: 'selection toolbar: Bold',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Toolbar', 'make me bold');
      await focusBodyEnd(page);
      await page.press('Home', SHIFT);
      await page.waitFor(`!!document.querySelector('.selection-toolbar')`, 'the selection toolbar');
      await page.click('.selection-toolbar [title^="Bold"]');
      await page.waitFor(`(document.querySelector(${JSON.stringify(`${EDITOR} strong`)})?.textContent ?? '').includes('make me bold')`, 'bold text');
    },
  },
  {
    id: 'F08',
    name: 'block handle: + inserts a line below and opens the / menu; Esc leaves the line empty',
    platforms: BOTH,
    async run({ page }) {
      const lines = () => page.evaluate<string>(`[...document.querySelectorAll(${JSON.stringify(`${EDITOR} p`)})].map((p) => p.textContent).join('|')`);
      await newNote(page, 'E2E Plus', 'a block');
      await page.hover(`${EDITOR} p`);
      await page.waitFor(`!!document.querySelector('[aria-label="Insert block below"]')`, 'the block handle');
      await page.click('[aria-label="Insert block below"]');
      await page.waitFor(`!!document.querySelector('.suggestion-menu')`, 'the / menu');
      await page.press('Escape');
      await page.waitFor(`!document.querySelector('.suggestion-menu')`, 'the / menu to close');
      // The "/" that + typed goes with the menu (it used to stay in the note).
      await eventually(lines, (l) => l === 'a block|', (l) => `lines: ${l}`);
      // A "/" the user types is theirs: Esc closes the menu and keeps it.
      await page.type('/');
      await page.waitFor(`!!document.querySelector('.suggestion-menu')`, 'the / menu for a typed "/"');
      await page.press('Escape');
      await page.waitFor(`!document.querySelector('.suggestion-menu')`, 'the / menu to close');
      await eventually(lines, (l) => l === 'a block|/', (l) => `lines: ${l}`);
    },
  },
  {
    id: 'F09',
    name: 'block handle: drag a block below another and back; the handle stays with the block grabbed, and usable after (renderer drag)',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Blocks', 'First block');
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('Second block');
      await sleep(200);
      await page.hover(`${EDITOR} p`, 'First block');
      await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, 'the drag handle');
      const grip = await page.center('[aria-label="Drag to move block"]');
      const second = await page.evaluate<{ x: number; y: number }>(`(() => {
        const p = [...document.querySelectorAll(${JSON.stringify(`${EDITOR} p`)})].find((e) => e.textContent.includes('Second block'));
        const r = p.getBoundingClientRect();
        return { x: r.right - 4, y: r.top + r.height / 2 }; // the end of the line: "drop after this block"
      })()`);
      // A quick first movement reaches another line before the browser starts the drag: the handle stays with
      // the block that was grabbed (it used to jump, and the other line was dragged).
      await page.evaluate(`(() => {
        const opts = { bubbles: true, cancelable: true, buttons: 1, clientX: ${second.x}, clientY: ${second.y} };
        document.querySelector('[aria-label="Drag to move block"]').dispatchEvent(new MouseEvent('mousedown', { ...opts, clientX: ${grip.x}, clientY: ${grip.y} }));
        document.elementFromPoint(${second.x}, ${second.y}).dispatchEvent(new MouseEvent('mousemove', opts));
      })()`);
      await sleep(100);
      const held = await page.center('[aria-label="Drag to move block"]');
      if (Math.abs(held.y - grip.y) > 1) throw new Error(`the handle jumped to another line while grabbed (y ${grip.y} → ${held.y})`);
      await page.html5Drag(grip, second);
      await page.waitFor(
        `[...document.querySelectorAll(${JSON.stringify(`${EDITOR} p`)})].map((p) => p.textContent).join('|').startsWith('Second block|First block')`,
        'the blocks swapped',
      );
      // The handle comes back for the next block, and a second drag works (it used to stay hidden
      // until the note was reopened: dragend went to a grip that the drop had removed).
      await page.hover(`${EDITOR} p`, 'Second block');
      await page.hover(`${EDITOR} p`, 'First block');
      await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, 'the drag handle after the drag');
      const grip2 = await page.center('[aria-label="Drag to move block"]');
      const second2 = await page.evaluate<{ x: number; y: number }>(`(() => {
        const p = [...document.querySelectorAll(${JSON.stringify(`${EDITOR} p`)})].find((e) => e.textContent.includes('Second block'));
        const r = p.getBoundingClientRect();
        return { x: r.left + 4, y: r.top + 2 }; // the top of the line: "drop before this block"
      })()`);
      await page.html5Drag(grip2, second2);
      await page.waitFor(
        `[...document.querySelectorAll(${JSON.stringify(`${EDITOR} p`)})].map((p) => p.textContent).join('|').startsWith('First block|Second block')`,
        'the blocks swapped back',
      );
    },
  },
];
