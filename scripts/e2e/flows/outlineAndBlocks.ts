// Block menu, outline folding, cross-note block move and drop undo flows (F44–F46, F89).

import { ALT, CTRL, SHIFT, sleep } from '../cdp';
import {
  BOTH,
  EDITOR,
  MENU,
  SAVE_MS,
  blockIdExists,
  blockIdOf,
  clickLineEnd,
  eventually,
  expect,
  focusBodyEnd,
  newNote,
  pickSuggestion,
  placeCaret,
  reload,
  rowCenter,
  selectNote,
  type Flow,
} from './helpers';

export const outlineAndBlocksFlows: Flow[] = [
  {
    id: 'F44',
    name: 'block menu (⋮⋮ click): turn into keeps the block and its id, Code is off for a line with a link, duplicate gives its link a new one, delete is one undo step; what is typed right after a duplicate or a turn into is undone apart from it; all from the keyboard too',
    platforms: BOTH,
    async run({ page }) {
      /** Hover the line holding `text`, click its ⋮⋮, and wait for the menu to take the focus. */
      const openMenu = async (selector: string, text: string) => {
        await page.hover(selector, text);
        await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, `the handle of "${text}"`);
        await page.click('[aria-label="Drag to move block"]');
        await page.waitFor(`!!document.activeElement?.closest(${JSON.stringify(MENU)})`, `the block menu of "${text}", focused`);
      };
      const menuClosed = `!document.querySelector(${JSON.stringify(MENU)})`;
      const editorFocused = `document.activeElement === document.querySelector(${JSON.stringify(EDITOR)})`;
      const lines = () =>
        page.evaluate<string>(`[...document.querySelectorAll(${JSON.stringify(`${EDITOR} :is(p, h1, h2, h3, li)`)})].filter((e) => !e.matches('li p')).map((e) => e.tagName.toLowerCase() + ':' + e.textContent).join('|')`);

      await newNote(page, 'E2E Menu target');
      await newNote(page, 'E2E Menu', 'Plain line');
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('Linked [[E2E Menu target');
      await pickSuggestion(page, 'E2E Menu target');
      await page.press('Enter');
      await page.type('Last line');
      await sleep(SAVE_MS);
      const plainId = await blockIdOf(page, 'Plain line');
      const lastId = await blockIdOf(page, 'Last line');
      expect(plainId && lastId, 'the lines have block ids');

      // Turn into, with the mouse: the heading is the same block.
      await openMenu(`${EDITOR} p`, 'Plain line');
      await page.click(`${MENU} [data-kind="h2"]`);
      await page.waitFor(`document.querySelector('${EDITOR} h2')?.textContent === 'Plain line'`, 'the line as a heading');
      expect((await blockIdOf(page, 'Plain line')) === plainId, 'the heading kept the line’s block id');
      await page.waitFor(`${menuClosed} && ${editorFocused}`, 'the menu closed and the editor focused');

      // A list item and back, from the keyboard: the item, then the line, keep the id.
      await openMenu(`${EDITOR} p`, 'Last line');
      for (let i = 0; i < 6; i++) await page.press('ArrowDown'); // Move to…, Delete, Heading 1, 2, 3, Bulleted list
      await page.waitFor(`document.activeElement?.dataset.kind === 'bullet'`, 'Bulleted list focused');
      await page.press('Enter');
      await page.waitFor(`document.querySelector('${EDITOR} ul > li')?.textContent === 'Last line'`, 'the line as a bullet item');
      expect((await blockIdOf(page, 'Last line')) === lastId, 'the item took the line’s block id');
      await openMenu(`${EDITOR} li`, 'Last line');
      await page.click(`${MENU} [data-kind="text"]`);
      await page.waitFor(`!document.querySelector('${EDITOR} ul') && [...document.querySelectorAll('${EDITOR} p')].some((p) => p.textContent === 'Last line')`, 'the item back as a line');
      expect((await blockIdOf(page, 'Last line')) === lastId, 'the line got its block id back');

      // A line with a link can't become code (its link would go); Esc leaves the block selected.
      await openMenu(`${EDITOR} p`, 'Linked');
      expect(await page.evaluate<boolean>(`document.querySelector('${MENU} [data-kind="code"]').disabled`), 'Code is offered for a line with a link');
      const typed = await lines();
      await page.press('z', CTRL); // in the menu: nothing, neither the note's undo nor the browser's
      await sleep(200);
      expect((await lines()) === typed, `Ctrl+Z in the menu changed the note: ${await lines()}, not ${typed}`);
      await page.press('Escape');
      await page.waitFor(`${menuClosed} && ${editorFocused} && !!document.querySelector('${EDITOR} p.ProseMirror-selectednode .relation-chip')`, 'the menu closed, the line still selected');

      // Duplicate (the first item, focused): the copy's chip gets a link of its own once saved.
      await openMenu(`${EDITOR} p`, 'Linked');
      await page.press('Enter');
      const chipIds = () => page.evaluate<string[]>(`[...document.querySelectorAll('${EDITOR} .relation-chip')].map((c) => c.dataset.relationId)`);
      await eventually(chipIds, (ids) => ids.length === 2 && ids[0] !== ids[1] && ids.every(Boolean), (ids) => `chips after the duplicate: ${ids.join(', ')}`, 10_000);

      // Delete with the Delete key, then one Ctrl+Z brings the line back, same id.
      await openMenu(`${EDITOR} p`, 'Last line');
      await page.press('Delete');
      await page.waitFor(`${menuClosed} && ![...document.querySelectorAll('${EDITOR} p')].some((p) => p.textContent === 'Last line')`, 'the line deleted');
      await page.press('z', CTRL);
      await page.waitFor(blockIdExists(lastId), 'the deleted line back after one undo');

      // Typed at once after an action, where it acted: a step of its own, however fast, both ways.
      const own = async (what: string, act: () => Promise<void>, done: string, typed: string) => {
        const start = await lines();
        const reads = (last: string, when: string) => {
          const want = start.replace('p:Last line', last);
          return eventually(lines, (l) => l === want, (l) => `${what}, ${when}: ${l}, not ${want}`);
        };
        await openMenu(`${EDITOR} p`, 'Last line');
        await act();
        await page.type('x');
        await reads(typed, 'then typing');
        await page.press('z', CTRL);
        await reads(done, 'Ctrl+Z after typing');
        await page.press('z', CTRL);
        await reads('p:Last line', 'a second Ctrl+Z');
        await page.press('y', CTRL);
        await reads(done, 'Ctrl+Y');
        await page.press('y', CTRL);
        await reads(typed, 'a second Ctrl+Y');
        await page.press('z', CTRL);
        await page.press('z', CTRL);
        await reads('p:Last line', 'both undone again');
      };
      // The copy is selected, so the typed letter takes its place.
      await own('Duplicate', () => page.press('Enter'), 'p:Last line|p:Last line', 'p:Last line|p:x');
      await own('Turn into a heading', () => page.click(`${MENU} [data-kind="h1"]`), 'h1:Last line', 'h1:Last linex');

      await sleep(SAVE_MS);
      const before = await lines();
      await reload(page);
      await selectNote(page, 'E2E Menu');
      await eventually(lines, (l) => l === before, (l) => `after a reload: ${l}, not ${before}`);
      expect(before.startsWith('h2:Plain line|p:Linked E2E Menu target'), `the note reads ${before}`);
      expect((await chipIds()).length === 2, 'both links survived the reload');
    },
  },
  {
    id: 'F45',
    name: 'outline: fold a list item and a heading (keys, the handle arrow, "…"); Enter and Delete at a folded line; Alt+Shift+↑/↓ move items and folded sections, each an undo step apart from what is typed next, a drag moves a folded section; ids and links kept; an edit never hides a block; folds last the session, not a reload',
    platforms: BOTH,
    async run({ page }) {
      /** The note's top-level blocks, "(hidden)" marking what a fold hides. */
      const blocks = () =>
        page.evaluate<string>(`[...document.querySelector(${JSON.stringify(EDITOR)}).children].map((e) => (e.classList.contains('fold-hidden') ? '(hidden)' : '') + e.tagName.toLowerCase() + ':' + [...e.childNodes].filter((n) => !n.classList?.contains('fold-more')).map((n) => n.textContent).join('')).join('|')`);
      const hiddenText = `[...document.querySelectorAll('${EDITOR} .fold-hidden')].map((e) => e.textContent).join('|')`;
      /**
       * Click a line's own text and put the cursor at its end. Not the middle of the line: in a
       * narrow window that is on a folded line's "…", which unfolds it (CI, 2026-12-10).
       */
      const lineEnd = async (selector: string, text: string) => {
        const at = await page.evaluate<{ x: number; y: number } | null>(`(() => {
          const line = [...document.querySelectorAll(${JSON.stringify(`${EDITOR} ${selector}`)})].find((e) => e.textContent.includes(${JSON.stringify(text)}));
          const first = line && [...line.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
          if (!first) return null;
          line.scrollIntoView({ block: 'nearest' });
          const range = document.createRange();
          range.setStart(first, 0);
          range.setEnd(first, 1);
          const r = range.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        expect(at, `no text to click in the line "${text}"`);
        await page.clickAt(at!);
        await page.press('End');
      };
      const MOVE = ALT | SHIFT;

      await newNote(page, 'E2E Outline target');
      await newNote(page, 'E2E Outline', 'Intro');
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('# Alpha');
      await page.press('Enter');
      await page.type('alpha text [[E2E Outline target');
      await pickSuggestion(page, 'E2E Outline target');
      await page.press('Enter');
      await page.type('- parent');
      await page.press('Enter');
      await page.press('Tab');
      await page.type('child');
      for (let i = 0; i < 3; i++) await page.press('Enter'); // out of the sub-list, then out of the list
      await page.type('# Beta');
      await page.press('Enter');
      await page.type('beta text');
      await sleep(SAVE_MS);
      const start = await blocks();
      expect(start === 'p:Intro|h1:Alpha|p:alpha text E2E Outline target |ul:parentchild|h1:Beta|p:beta text|p:', `the note reads ${start}`);
      const alphaId = await blockIdOf(page, 'Alpha');
      const chipId = await page.evaluate<string>(`document.querySelector('${EDITOR} .relation-chip').dataset.relationId`);
      expect(alphaId && chipId, 'the heading has a block id and the chip a link');

      // A list item, with the keys: its sub-item hides; Enter at its end adds an item after it.
      await lineEnd('li p', 'parent');
      await page.press('{', CTRL | SHIFT);
      await page.waitFor(`${hiddenText} === 'child'`, 'the sub-item hidden');
      await page.press('Enter');
      await page.type('sibling');
      const items = () => page.evaluate<string>(`[...document.querySelector(${JSON.stringify(EDITOR)}).querySelectorAll(':scope > ul > li')].map((li) => li.textContent).join('|') + ' / hidden: ' + ${hiddenText}`);
      await eventually(items, (i) => i === 'parent…child|sibling / hidden: child', (i) => `a new item after the folded one, which stays folded: ${i}`);
      // Alt+Shift+↑ moves the new item above the folded one, which keeps its sub-item.
      await page.press('ArrowUp', MOVE);
      await eventually(items, (i) => i === 'sibling|parent…child / hidden: child', (i) => `the item moved above: ${i}`);
      await page.press('}', CTRL | SHIFT); // the cursor is in "sibling": nothing to unfold
      expect((await page.evaluate<string>(hiddenText)) === 'child', 'Ctrl+Shift+] on another item opened the fold');
      await page.click(`${EDITOR} .fold-more`);
      await page.waitFor(`${hiddenText} === ''`, 'the item unfolded by its "…"');

      // A heading, with the handle's arrow: its section hides.
      await page.hover(`${EDITOR} h1`, 'Alpha');
      await page.click('[aria-label="Fold block"]');
      await eventually(() => page.evaluate<string>(hiddenText), (h) => h === 'alpha text E2E Outline target |siblingparentchild', (h) => `the section hidden: ${JSON.stringify(h)}`);
      await page.waitFor(`!!document.querySelector('[aria-label="Unfold block"]')`, 'the arrow turned');
      // Delete at the end of the folded line opens it rather than pulling hidden text up.
      await lineEnd('h1', 'Alpha');
      await page.press('Delete');
      await page.waitFor(`${hiddenText} === ''`, 'Delete opened the fold');
      expect((await blocks()) === 'p:Intro|h1:Alpha|p:alpha text E2E Outline target |ul:siblingparentchild|h1:Beta|p:beta text|p:', 'Delete changed the text');
      await page.press('{', CTRL | SHIFT);
      await page.waitFor(`${hiddenText} !== ''`, 'folded again with the keys');

      // Alt+Shift+↓ on the folded heading: the two sections swap, and it stays folded; ↑ puts it back.
      await page.press('ArrowDown', MOVE);
      await eventually(blocks, (b) => b === 'p:Intro|h1:Beta|p:beta text|p:|h1:Alpha|(hidden)p:alpha text E2E Outline target |(hidden)ul:siblingparentchild|(hidden)p:', (b) => `after Alt+Shift+↓: ${b}`);
      await page.press('ArrowUp', MOVE);
      // (While the section was last, the editor added an empty line at the end; it came back with it.)
      await eventually(blocks, (b) => /^p:Intro\|h1:Alpha\|\(hidden\)p:alpha text E2E Outline target \|\(hidden\)ul:siblingparentchild\|(\(hidden\)p:\|)?h1:Beta\|p:beta text/.test(b), (b) => `after Alt+Shift+↑: ${b}`);
      // Two moves are two undo steps: one Ctrl+Z takes back only the last.
      await page.press('z', CTRL);
      await eventually(blocks, (b) => b.startsWith('p:Intro|h1:Beta|p:beta text|p:|h1:Alpha|(hidden)'), (b) => `after one undo: ${b}`);
      await page.press('z', CTRL);
      await eventually(blocks, (b) => b.startsWith('p:Intro|h1:Alpha'), (b) => `after two undos: ${b}`);

      // Typed at once after a move: a step of its own. Undone and redone in order, the section staying folded.
      await lineEnd('h1', 'Alpha');
      // The chip in the hidden line may still be loading its name: the whole note is compared from here on.
      await eventually(blocks, (b) => b.includes('|(hidden)p:alpha text E2E Outline target |'), (b) => `the chip’s name: ${b}`);
      const unmoved = await blocks();
      await page.press('ArrowDown', MOVE);
      await page.type('z');
      // (The chip in the moved section reads "…" until its name has loaded again.)
      await eventually(blocks, (b) => b.startsWith('p:Intro|h1:Beta') && b.includes('|h1:Alphaz|(hidden)p:alpha text E2E Outline target |'), (b) => `moved, then typed: ${b}`);
      const typedOn = await blocks();
      const moved = typedOn.replace('h1:Alphaz', 'h1:Alpha');
      const steps: Array<[what: string, key: string, reads: string]> = [
        ['Ctrl+Z', 'z', moved],
        ['a second Ctrl+Z', 'z', unmoved],
        ['Ctrl+Y', 'y', moved],
        ['a second Ctrl+Y', 'y', typedOn],
        ['Ctrl+Z again', 'z', moved],
        ['a second Ctrl+Z again', 'z', unmoved],
      ];
      for (const [what, key, reads] of steps) {
        await page.press(key, CTRL);
        await eventually(blocks, (b) => b === reads, (b) => `after ${what}: ${b}, not ${reads}`);
      }

      // An edit never hides what was visible: Beta moved up over the folded section in one step
      // leaves its text to Alpha's section, so that fold opens.
      await lineEnd('h1', 'Beta');
      await page.press('ArrowUp', MOVE);
      await eventually(blocks, (b) => b.startsWith('p:Intro|h1:Beta|h1:Alpha|p:alpha text E2E Outline target |ul:siblingparentchild|p:beta text'), (b) => `Beta moved over the folded section: ${b}`);

      // Enter at the end of the folded heading starts a heading of its level after the section.
      await lineEnd('h1', 'Alpha');
      await page.press('{', CTRL | SHIFT);
      await page.waitFor(`${hiddenText} !== ''`, 'folded again');
      await page.press('Enter');
      await page.type('Gamma');
      await eventually(blocks, (b) => b === 'p:Intro|h1:Beta|h1:Alpha|(hidden)p:alpha text E2E Outline target |(hidden)ul:siblingparentchild|(hidden)p:beta text|(hidden)p:|h1:Gamma|p:', (b) => `after Enter: ${b}`);

      // A drag by ⋮⋮ moves the folded heading with its whole section, here above Beta.
      await page.hover(`${EDITOR} h1`, 'Beta');
      await page.hover(`${EDITOR} h1`, 'Alpha');
      await page.waitFor(`!!document.querySelector('[aria-label="Unfold block"]')`, 'the folded heading’s handle');
      const grip = await page.center('[aria-label="Drag to move block"]');
      const above = await page.evaluate<{ x: number; y: number }>(`(() => {
        const r = [...document.querySelectorAll('${EDITOR} h1')].find((h) => h.textContent === 'Beta').getBoundingClientRect();
        return { x: r.left + 4, y: r.top + 2 };
      })()`);
      await page.html5Drag(grip, above);
      const afterDrag = 'p:Intro|h1:Alpha|(hidden)p:alpha text E2E Outline target |(hidden)ul:siblingparentchild|(hidden)p:beta text|(hidden)p:|h1:Beta|h1:Gamma|p:';
      await eventually(blocks, (b) => b === afterDrag, (b) => `after the drag: ${b}`);

      // The heading, the link and its chip are the same ones: a move copies nothing.
      const movedId = await page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} h1')].find((h) => h.firstChild?.textContent === 'Alpha')?.dataset.blockId ?? ''`);
      expect(movedId === alphaId, `the moved heading's block id is ${movedId}, not ${alphaId}`);
      const chips = await page.evaluate<string[]>(`[...document.querySelectorAll('${EDITOR} .relation-chip')].map((c) => c.dataset.relationId)`);
      expect(chips.length === 1 && chips[0] === chipId, `the link after the moves: ${chips.join(', ')}`);

      // Folds last while the app is open, also across notes, but not over a reload; the text does.
      await sleep(SAVE_MS);
      const saved = await page.evaluate<string>(`[...document.querySelector(${JSON.stringify(EDITOR)}).children].map((e) => e.textContent.replace('…', '')).join('|')`);
      await selectNote(page, 'E2E Outline target');
      await selectNote(page, 'E2E Outline');
      await page.waitFor(`${hiddenText} !== ''`, 'the fold kept when coming back to the note');
      await reload(page);
      await selectNote(page, 'E2E Outline');
      await eventually(blocks, (b) => b === afterDrag.replaceAll('(hidden)', ''), (b) => `after a reload: ${b}`);
      const reloaded = await page.evaluate<string>(`[...document.querySelector(${JSON.stringify(EDITOR)}).children].map((e) => e.textContent).join('|')`);
      expect(reloaded === saved, `the text after a reload: ${reloaded}, not ${saved}`);
    },
  },
  {
    id: 'F46',
    name: 'blocks move to another note, by Move to… (keys) and by a drag onto its row: at its end, with their ids; their links and the links to them follow; Ctrl+Z in the note takes the move back, and nothing typed before it, and Ctrl+Shift+Z moves again; the note’s own row refuses',
    platforms: BOTH,
    async run({ page }) {
      /** The center note's lines, top-level and list items, as `tag:text`. */
      const lines = () =>
        page.evaluate<string>(`[...document.querySelectorAll(${JSON.stringify(`${EDITOR} :is(p, h1, h2, h3, li)`)})].filter((e) => !e.matches('li p')).map((e) => e.tagName.toLowerCase() + ':' + e.textContent.trim()).join('|')`);
      const idOfLine = (start: string) =>
        page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} p[data-block-id]')].find((p) => p.textContent.startsWith(${JSON.stringify(start)}))?.dataset.blockId ?? ''`);
      const chipIds = () => page.evaluate<string[]>(`[...document.querySelectorAll('${EDITOR} .relation-chip')].map((c) => c.dataset.relationId)`);
      const handleOf = async (start: string) => {
        await page.hover(`${EDITOR} p`, start);
        await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, `the handle of "${start}"`);
      };
      const toast = (text: string) => `document.querySelector('.toast:not(.toast-error)')?.textContent.includes(${JSON.stringify(text)})`;

      await newNote(page, 'E2E Move target', 'target text');
      await newNote(page, 'E2E Move linked');
      await newNote(page, 'E2E Move', 'stays');
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('goes by menu [[E2E Move linked');
      await pickSuggestion(page, 'E2E Move linked');
      await page.press('Enter');
      await page.type('goes by drag');
      await sleep(SAVE_MS);
      const menuId = await idOfLine('goes by menu');
      const dragId = await idOfLine('goes by drag');
      const [chipId] = await chipIds();
      expect(menuId && dragId && chipId, 'the lines have block ids and the chip a link');

      // Another note links to the line that will move.
      await newNote(page, 'E2E Move citer');
      await focusBodyEnd(page);
      await page.type('cites [[E2E Move#goes by menu');
      await pickSuggestion(page, 'goes by menu');
      await sleep(SAVE_MS);

      // Typed after reopening, so there is something for Ctrl+Z to take back.
      await selectNote(page, 'E2E Move');
      await placeCaret(page, 'stays', 'end');
      await page.type('!');

      // Move to…, from the keyboard: ↓ to it, Enter, the note's name, Enter.
      await handleOf('goes by menu');
      await page.click('[aria-label="Drag to move block"]');
      await page.waitFor(`!!document.activeElement?.closest(${JSON.stringify(MENU)})`, 'the block menu, focused');
      await page.press('ArrowDown');
      await page.waitFor(`document.activeElement?.textContent.includes('Move to…')`, 'Move to… focused');
      await page.press('Enter');
      await page.waitFor(`document.activeElement?.matches('.move-picker-search')`, 'the search box focused');
      await page.type('E2E Move tar');
      await page.waitFor(`document.querySelector('${MENU} [role="option"][aria-selected="true"]')?.textContent.includes('E2E Move target')`, 'the target offered first');
      expect(!(await page.evaluate<boolean>(`[...document.querySelectorAll('${MENU} [role="option"]')].some((o) => o.textContent.endsWith('E2E Move'))`)), 'the note offered itself');
      await page.press('Enter');
      await page.waitFor(toast('Moved to “E2E Move target”'), 'the message');
      await eventually(lines, (l) => l === 'p:stays!|p:goes by drag', (l) => `after Move to…: ${l}`);
      // Ctrl+Z takes back the move, and nothing typed before it: a move empties the note's history (decision #133).
      const KEYS: Array<[what: string, modifiers: number, reads: string]> = [
        ['Ctrl+Z', CTRL, 'p:stays!|p:goes by menu E2E Move linked|p:goes by drag'],
        ['a second Ctrl+Z', CTRL, 'p:stays!|p:goes by menu E2E Move linked|p:goes by drag'],
        ['Ctrl+Shift+Z', CTRL | SHIFT, 'p:stays!|p:goes by drag'],
        ['a second Ctrl+Shift+Z', CTRL | SHIFT, 'p:stays!|p:goes by drag'],
      ];
      for (const [what, modifiers, reads] of KEYS) {
        await page.press('z', modifiers);
        await eventually(lines, (l) => l === reads, (l) => `after ${what}: ${l}`);
      }

      // The note's own row refuses the drag; the target's row takes it. Each row is found right
      // before its drag, once the saves have landed: a save moves its note to the top of the list.
      await sleep(SAVE_MS);
      const dragTo = async (row: string) => {
        await handleOf('goes by drag');
        const grip = await page.center('[aria-label="Drag to move block"]');
        return page.html5Drag(grip, await rowCenter(page, row));
      };
      // (The window guard cancels every dragover with "drop: none", so the drag helper can't say it
      // was refused: what counts is that nothing moved.)
      await dragTo('E2E Move');
      await sleep(SAVE_MS);
      expect((await lines()) === 'p:stays!|p:goes by drag', `the note’s own row took its block: ${await lines()}`);
      const dropped = await dragTo('E2E Move target');
      expect(dropped === 'dropped', `the drag onto the row: ${dropped}`);
      await eventually(lines, (l) => l === 'p:stays!', (l) => `after the drag: ${l}`);
      // Grabbing ⋮⋮ took the focus out of the note; the keys are the note's again after the drop. Pressed three
      // times at once: both moves, and no older change (the note made before them).
      for (let i = 0; i < 3; i++) await page.press('z', CTRL);
      await eventually(lines, (l) => l === 'p:stays!|p:goes by menu E2E Move linked|p:goes by drag', (l) => `after the drag and three Ctrl+Z: ${l}`);
      for (let i = 0; i < 3; i++) await page.press('z', CTRL | SHIFT);
      await eventually(lines, (l) => l === 'p:stays!', (l) => `after three Ctrl+Shift+Z: ${l}`);
      await sleep(SAVE_MS);

      // The other note: both lines at its end, with their ids; the chip's link goes with them.
      const target = 'p:target text|p:goes by menu E2E Move linked|p:goes by drag';
      await selectNote(page, 'E2E Move target');
      await eventually(lines, (l) => l === target, (l) => `the target reads ${l}`);
      expect((await idOfLine('goes by menu')) === menuId && (await idOfLine('goes by drag')) === dragId, 'the lines came with new ids');
      expect((await chipIds()).join() === chipId, `the link in the target: ${(await chipIds()).join()}`);
      await page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes('E2E Move linked')`, 'the link listed with the target');

      // The link to the moved line names its new note, and opens it there.
      await selectNote(page, 'E2E Move citer');
      await page.waitFor(`[...document.querySelectorAll('${EDITOR} .relation-chip')].some((c) => c.textContent.includes('E2E Move target › goes by menu') && !c.classList.contains('broken'))`, 'the citing chip naming the new note');
      await page.click(`${EDITOR} .relation-chip`, 'E2E Move target', { modifiers: CTRL });
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Move target'`, 'the target note opened');
      await page.waitFor(`document.querySelector('${EDITOR} .block-revealed')?.dataset.blockId === ${JSON.stringify(menuId)}`, 'the moved line shown');

      // All of it is stored.
      await reload(page);
      await selectNote(page, 'E2E Move target');
      await eventually(lines, (l) => l === target, (l) => `the target after a reload: ${l}`);
      await selectNote(page, 'E2E Move');
      await eventually(lines, (l) => l === 'p:stays!', (l) => `the note after a reload: ${l}`);

      // Typing in the moved line itself, and the Enter keys around it, can't be undone once it has been away.
      await newNote(page, 'E2E Move typed', 'one');
      await focusBodyEnd(page);
      for (const line of ['goes by drag', 'three']) {
        await page.press('Enter');
        await sleep(600); // an undo step of its own
        await page.type(line);
        await sleep(600);
      }
      await sleep(SAVE_MS);
      await dragTo('E2E Move target');
      await eventually(lines, (l) => l === 'p:one|p:three', (l) => `the typed note after the drag: ${l}`);
      await page.press('z', CTRL);
      await eventually(lines, (l) => l === 'p:one|p:goes by drag|p:three', (l) => `the typed note after Ctrl+Z: ${l}`);
      // The same with something typed since the move that stays: the toast's Undo, then the keys in the note.
      await page.press('z', CTRL | SHIFT);
      await eventually(lines, (l) => l === 'p:one|p:three', (l) => `the typed note after Ctrl+Shift+Z: ${l}`);
      await placeCaret(page, 'three', 'end');
      await page.type('!');
      await page.waitFor(`[...document.querySelectorAll('.toast button')].some((b) => b.textContent === 'Undo')`, 'the toast’s Undo');
      await page.click('.toast button', 'Undo');
      await eventually(lines, (l) => l === 'p:one|p:goes by drag|p:three!', (l) => `the typed note after the toast’s Undo: ${l}`);
      await placeCaret(page, 'three!', 'end');
      for (let i = 0; i < 12; i++) await page.press('z', CTRL);
      await sleep(SAVE_MS);
      expect((await lines()) === 'p:one|p:goes by drag|p:three!', `the typed note after twelve Ctrl+Z: ${await lines()}`);
      expect(await page.evaluate<boolean>(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Move typed'`), 'the note itself was undone');
    },
  },
  {
    id: 'F89',
    name: 'a drop is an undo step of its own: typed at once after a drag by ⋮⋮ (one block, several, a folded section, and into the Inspector’s editor), Ctrl+Z takes back the typing alone, then the drag; Ctrl+Y brings back the drag, then the typing',
    platforms: BOTH,
    async run({ page }) {
      const GRIP = '[aria-label="Drag to move block"]';
      const IN = '.inspector-editor .ProseMirror';
      /** An editor's top-level blocks as `tag:text`, folded or not: a redo of the drag opens a fold (undo.md). */
      const blocks = (editor: string) =>
        page.evaluate<string>(`[...document.querySelector(${JSON.stringify(editor)}).children].map((e) => e.tagName.toLowerCase() + ':' + [...e.childNodes].filter((n) => !n.classList?.contains('fold-more')).map((n) => n.textContent).join('')).join('|')`);
      const reads = (want: string, when: string, editor = EDITOR) => eventually(() => blocks(editor), (b) => b === want, (b) => `${when}: ${b}, not ${want}`);
      /** The pointer on a line of the note, and its ⋮⋮. */
      const gripOf = async (text: string, modifiers = 0) => {
        const at = await page.center(`${EDITOR} :is(p, h1)`, text);
        // Two movements: the first one closes an open menu when Shift is held.
        for (const x of [at.x, at.x + 2]) await page.mouse('mouseMoved', { x, y: at.y }, { button: 'none', modifiers });
        await eventually(
          () => page.evaluate<number>(`(() => { const r = document.querySelector('${GRIP}')?.getBoundingClientRect(); return r ? r.top + r.height / 2 : -1; })()`),
          (y) => Math.abs(y - at.y) < 16,
          (y) => `the handle of "${text}" at ${at.y}, not ${y}`,
        );
        return page.center(GRIP);
      };
      /** Low at the right end of a line: a block dropped there lands after it. */
      const after = (text: string, editor = EDITOR) =>
        page.evaluate<{ x: number; y: number }>(`(() => {
          const line = [...document.querySelectorAll(${JSON.stringify(`${editor} p`)})].find((e) => e.textContent === ${JSON.stringify(text)});
          line.scrollIntoView({ block: 'nearest' });
          const r = line.getBoundingClientRect();
          return { x: r.right - 4, y: r.bottom - 2 };
        })()`);
      /**
       * Drags and types, then undoes both and redoes both, one step at a time. The history joins edits less than
       * half a second apart, by `Date.now()`: the page's clock stands still from before the drag until the editor
       * has the typed text, so a slow computer can't part them.
       */
      const check = async (what: string, drag: () => Promise<string>, type: () => Promise<void>, want: { before: string; dropped: string; typed: string }, editor = EDITOR) => {
        await page.evaluate(`(() => { const real = Date.now; const at = real(); Date.now = () => at; window.restoreClock = () => { Date.now = real; }; })()`);
        try {
          const outcome = await drag();
          expect(outcome === 'dropped', `${what}, the drag: ${outcome}`);
          await type();
          await page.waitFor(`document.querySelector(${JSON.stringify(editor)}).editor.state.doc.textContent.includes('X')`, `${what}: the typed text in the editor`);
        } finally {
          await page.evaluate(`window.restoreClock()`);
        }
        await reads(want.typed, `${what}, dragged and typed`, editor);
        const steps: Array<[when: string, key: string, reads: string]> = [
          ['Ctrl+Z', 'z', want.dropped],
          ['a second Ctrl+Z', 'z', want.before],
          ['Ctrl+Y', 'y', want.dropped],
          ['a second Ctrl+Y', 'y', want.typed],
        ];
        for (const [when, key, state] of steps) {
          await page.press(key, CTRL);
          await reads(state, `${what}, ${when}`, editor);
        }
      };
      /** A new note with these lines. */
      const note = async (title: string, lines: string[]) => {
        await newNote(page, title, lines[0]);
        await focusBodyEnd(page);
        for (const line of lines.slice(1)) {
          await page.press('Enter');
          await page.type(line);
        }
        await sleep(SAVE_MS);
      };

      // One block: ProseMirror's own drop. The block stays selected, so what is typed takes its place.
      await note('E2E Drop one', ['one', 'two', 'three']);
      const oneFrom = await gripOf('one');
      const oneTo = await after('three');
      await check('one block', () => page.html5Drag(oneFrom, oneTo), () => page.type('X'), {
        before: 'p:one|p:two|p:three',
        dropped: 'p:two|p:three|p:one',
        typed: 'p:two|p:three|p:X',
      });

      // Several blocks, selected by ⋮⋮ and Shift+click: the app's drop.
      await note('E2E Drop several', ['one', 'two', 'three', 'four']);
      await page.clickAt(await gripOf('one'));
      await page.waitFor(`!!document.activeElement?.closest(${JSON.stringify(MENU)})`, 'the block menu, focused');
      await page.clickAt(await gripOf('two', SHIFT), { modifiers: SHIFT });
      await page.waitFor(`document.querySelectorAll('${EDITOR} .block-selected').length === 2`, 'two blocks selected');
      const manyFrom = await gripOf('two');
      const manyTo = await after('four');
      await check('several blocks', () => page.html5Drag(manyFrom, manyTo), () => page.type('X'), {
        before: 'p:one|p:two|p:three|p:four',
        dropped: 'p:three|p:four|p:one|p:two',
        typed: 'p:three|p:four|p:X',
      });

      // A folded section, typed in at the end of its heading.
      await note('E2E Drop folded', ['intro', '# Alpha', 'alpha', '# Beta', 'beta']);
      await clickLineEnd(page, `${EDITOR} h1`);
      await page.press('{', CTRL | SHIFT);
      await page.waitFor(`document.querySelector('${EDITOR} .fold-hidden')?.textContent === 'alpha'`, 'the section folded');
      const foldedFrom = await gripOf('Alpha');
      const foldedTo = await after('beta');
      const headingEnd = async () => {
        await page.evaluate(`(() => {
          const heading = [...document.querySelectorAll('${EDITOR} h1')].find((h) => h.textContent.startsWith('Alpha'));
          getSelection().collapse(heading.firstChild, 'Alpha'.length);
        })()`);
        // The editor hears of it on selectionchange.
        await page.waitFor(`(() => { const s = document.querySelector('${EDITOR}').editor.state.selection; return s.empty && s.$head.parent.textContent === 'Alpha' && s.$head.parentOffset === 'Alpha'.length; })()`, 'the cursor at the end of the heading');
        await page.type('X');
      };
      await check('a folded section', () => page.html5Drag(foldedFrom, foldedTo), headingEnd, {
        // (The empty line at the end is the one the editor added under the last heading typed.)
        before: 'p:intro|h1:Alpha|p:alpha|h1:Beta|p:beta|p:',
        dropped: 'p:intro|h1:Beta|p:beta|h1:Alpha|p:alpha|p:',
        typed: 'p:intro|h1:Beta|p:beta|h1:AlphaX|p:alpha|p:',
      });

      // Into the Inspector's editor, which has no ⋮⋮ of its own: a block of the note dropped on a link's notes.
      await newNote(page, 'E2E Drop target');
      await note('E2E Drop beside', ['carried']);
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('see [[E2E Drop target');
      await pickSuggestion(page, 'E2E Drop target');
      await sleep(SAVE_MS);
      await page.click(`${EDITOR} .relation-chip`, 'E2E Drop target');
      await page.waitFor(`!!document.querySelector('${IN}')`, 'the Inspector’s editor');
      await page.click(IN);
      await page.type('kept');
      await sleep(SAVE_MS);
      const besideFrom = await gripOf('carried');
      const besideTo = await after('kept', IN);
      await check('into the Inspector', () => page.html5Drag(besideFrom, besideTo), () => page.type('X'), {
        before: 'p:kept',
        dropped: 'p:kept|p:carried',
        typed: 'p:kept|p:X',
      }, IN);
    },
  },
];
