// Right-click context menu flows across list, editor, whiteboard, and inspector (F68–F74).

import { CTRL, SHIFT, sleep } from '../cdp';
import {
  BOTH,
  EDITOR,
  FOLDER_ROW,
  MENU,
  MENU_CLOSED,
  MENU_OPEN,
  SAVE_MS,
  SCROLL_LIST,
  card,
  cardExpr,
  chipsAre,
  clickUndo,
  closeTrash,
  deleteNotes,
  dropOnBoard,
  emptyTrash,
  eventually,
  expect,
  focusBodyEnd,
  folderCenter,
  holdOf,
  listHas,
  listLacks,
  menuItems,
  newNote,
  openTrash,
  pickItem,
  pickSuggestion,
  reload,
  rightClickAt,
  rowCenter,
  selectNote,
  showEditor,
  showWhiteboard,
  toBareBoard,
  trashHas,
  type Flow,
} from './helpers';

export const contextMenusFlows: Flow[] = [
  {
    id: 'F68',
    name: 'right-click in the list: a menu that selects nothing, from the mouse, the Menu key and Shift+F10; pin, move, rename, open and delete from it, each as its button does, with the focus where it belongs; closed by Esc, a click, a scroll or its note gone; on a folder, a new note in it',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Menu one', 'first body');
      await newNote(page, 'E2E Menu two', 'second body');
      await sleep(SAVE_MS);
      const toastSays = (text: string) => page.waitFor(`document.querySelector('.toast')?.textContent.startsWith(${JSON.stringify(text)})`, `the toast “${text}”`);
      const row = (name: string) => `[...document.querySelectorAll('.entity-list li[data-entity]')].find((r) => r.querySelector('.entity-name').textContent === ${JSON.stringify(name)})`;
      const onRow = (name: string) => page.waitFor(`${row(name)}?.contains(document.activeElement)`, `the focus on the row of ${name}`);
      const title = () => page.evaluate<string>(`document.querySelector('.editor-pane .title-input')?.value ?? 'no editor'`);

      // It only asks: the open note stays, the row is outlined, and Esc gives the focus back.
      await rightClickAt(page, await rowCenter(page, 'E2E Menu one'));
      const items = await menuItems(page);
      expect(items.join('|') === 'Open|Show on the whiteboard|Pin to the top|Move to folder…|Delete', `offered: ${items.join('|')}`);
      expect((await title()) === 'E2E Menu two', 'a right-click opened the note');
      expect(await page.evaluate<boolean>(`${row('E2E Menu one')}.classList.contains('menu-target')`), 'the row is not outlined');
      await page.press('Escape');
      await page.waitFor(MENU_CLOSED, 'closed by Esc');
      await onRow('E2E Menu one');

      // The keys open the same one, at the row's lower edge, not over it.
      await page.press('ContextMenu');
      await page.waitFor(MENU_OPEN, 'the menu of the Menu key');
      const covers = `(() => { const m = document.querySelector('${MENU}').getBoundingClientRect(); const r = ${row('E2E Menu one')}.getBoundingClientRect(); return m.top < r.bottom && m.bottom > r.top; })()`;
      expect(!(await page.evaluate<boolean>(covers)), 'the menu covers its row');
      await page.press('ContextMenu'); // in the menu itself: nothing, neither the system's menu nor another
      expect(await page.evaluate<boolean>(`!document.querySelector('${MENU} button').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`), 'the page menu over ours');
      expect((await menuItems(page)).length === 5, 'the Menu key in the menu');
      await page.press('ArrowUp');
      await page.press('ArrowDown');
      await page.press('ArrowDown');
      await page.press('ArrowDown');
      await page.press('Enter');
      await toastSays('Pinned “E2E Menu one”');
      await onRow('E2E Menu one');
      await page.press('F10', SHIFT);
      await page.waitFor(MENU_OPEN, 'the menu of Shift+F10');
      await page.waitFor(`document.querySelectorAll('${MENU} button')[2].textContent === 'Unpin'`, 'Unpin, once it is pinned');
      await page.press('z', CTRL); // the menu's: the pin behind it stays
      await sleep(300);
      expect((await menuItems(page))[2] === 'Unpin', 'Ctrl+Z in the menu undid the pin');
      expect((await title()) === 'E2E Menu two', 'Ctrl+Z in the menu undid the title typed last');
      await pickItem(page, 'Unpin');
      await toastSays('Unpinned “E2E Menu one”');

      // Move to folder… keeps the focus it asks for, and gives it back.
      await rightClickAt(page, await rowCenter(page, 'E2E Menu one'));
      await pickItem(page, 'Move to folder…');
      await page.waitFor(`document.activeElement?.getAttribute('aria-label') === 'Find a folder'`, 'the picker, its search focused');
      await sleep(300);
      expect(await page.evaluate<boolean>(`document.activeElement?.getAttribute('aria-label') === 'Find a folder'`), 'the picker lost the focus');
      await page.press('Escape');
      await onRow('E2E Menu one');

      // A right-click elsewhere: the other one's menu, alone. A click beside it closes it, and so does a scroll.
      await rightClickAt(page, await rowCenter(page, 'E2E Menu one'));
      await rightClickAt(page, await rowCenter(page, 'E2E Menu two'));
      await menuItems(page);
      expect((await page.count('.menu-target')) === 1, 'more than one row outlined');
      await page.click('.editor-pane .title-input');
      await page.waitFor(MENU_CLOSED, 'closed by a click elsewhere');
      expect(await page.evaluate<boolean>(`document.activeElement.classList.contains('title-input')`), 'the click elsewhere lost the focus');
      await rightClickAt(page, await rowCenter(page, 'E2E Menu one'));
      const scrolled = await page.evaluate<boolean>(`(() => {
        const list = document.querySelector('.entity-list');
        list.querySelector('ul').style.marginBottom = '2000px'; // whatever notes there are, it scrolls
        const was = list.scrollTop;
        list.scrollTop += 20;
        return list.scrollTop !== was;
      })()`);
      expect(scrolled, 'the list is too short to scroll');
      await page.waitFor(MENU_CLOSED, 'closed by a scroll');

      // The list itself, and a new folder from there; renamed from its menu.
      await page.evaluate(`(() => { const list = document.querySelector('.entity-list'); list.querySelector('ul').style.marginBottom = ''; list.scrollTop = 0; })()`);
      await rightClickAt(page, await page.center('.entity-list .list-group'));
      expect((await menuItems(page)).join('|') === 'New note|New relation|New folder', 'the menu of the list');
      await pickItem(page, 'New folder');
      const naming = `document.activeElement?.classList.contains('folder-name-input')`;
      await page.waitFor(naming, 'the new folder’s name, to type');
      await page.press('Enter');
      await page.waitFor(`${FOLDER_ROW('New folder')}?.contains(document.activeElement)`, 'the folder’s row focused');
      await page.press('ContextMenu');
      await page.waitFor(MENU_OPEN, 'the folder’s menu');
      expect((await menuItems(page)).join('|') === 'Open|New note in it|New folder in it|Rename|Move to folder…|Delete the folder (its notes stay)', 'the menu of a folder');
      await pickItem(page, 'Rename');
      await sleep(300);
      expect(await page.evaluate<boolean>(naming), 'the rename ended when the menu closed');
      const field = await page.evaluate<boolean>(`document.activeElement.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
      expect(field && (await page.evaluate<boolean>(MENU_CLOSED)), 'the name being typed lost the system’s menu');
      await page.press('a', CTRL);
      await page.type('E2E Menu folder');
      await page.press('Enter');
      await page.waitFor(`!!${FOLDER_ROW('E2E Menu folder')}`, 'renamed');

      // New note in it: the folder opens and the note is in it, in the editor; one undo takes it back.
      await rightClickAt(page, await folderCenter(page, 'E2E Menu folder'));
      await pickItem(page, 'New note in it');
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === '' && !!document.activeElement?.closest('.ProseMirror')`, 'the new note, to type in');
      await page.type('made in the folder');
      const inside = `[...document.querySelectorAll('.entity-list li[data-entity]')].find((r) => r.querySelector('.entity-name').textContent === 'made in the folder')?.style.getPropertyValue('--depth') === '1'`;
      await page.waitFor(inside, 'the note shown inside the open folder');
      await sleep(SAVE_MS);
      await page.evaluate(`document.activeElement.blur()`);
      await page.press('z', CTRL);
      await toastSays('Undone: New note');
      await page.waitFor(`${FOLDER_ROW('E2E Menu folder')}?.querySelector('.entity-time').textContent === '0'`, 'the folder empty again');
      await page.press('z', CTRL | SHIFT);
      await page.waitFor(inside, 'back in its folder');

      // Its note deleted elsewhere: the menu closes, and stays closed when the note comes back.
      await rightClickAt(page, await rowCenter(page, 'made in the folder'));
      await page.evaluate(`[...document.querySelectorAll('.toast button')].find((b) => b.textContent === 'Undo').click()`);
      await page.waitFor(MENU_CLOSED, 'closed with its note');
      await page.click('.toast button', 'Redo');
      await page.waitFor(listHas('made in the folder'), 'the note back');
      expect(await page.evaluate<boolean>(MENU_CLOSED), 'the menu opened again by itself');

      // Open, from the whiteboard too; Delete, with its Undo.
      await showWhiteboard(page);
      await rightClickAt(page, await rowCenter(page, 'E2E Menu one'));
      await pickItem(page, 'Open');
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Menu one'`, 'the note in the editor');
      await rightClickAt(page, await rowCenter(page, 'E2E Menu one'));
      await pickItem(page, 'Delete');
      await toastSays('Deleted “E2E Menu one”');
      await page.waitFor(listLacks('E2E Menu one'), 'deleted');
      await clickUndo(page);
      await page.waitFor(listHas('E2E Menu one'), 'back');
      await rightClickAt(page, await folderCenter(page, 'E2E Menu folder'));
      await pickItem(page, 'Delete the folder');
      await toastSays('Deleted folder “E2E Menu folder”. What was in it moved up.');

      // At the window's bottom edge: inside the window, and not under the pointer.
      const low = await page.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('.entity-list').getBoundingClientRect(); return { x: r.right - 12, y: r.bottom - 6 }; })()`);
      await rightClickAt(page, low);
      const box = await page.evaluate<{ left: number; top: number; right: number; bottom: number; w: number; h: number }>(
        `(() => { const r = document.querySelector('${MENU}').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: innerWidth, h: innerHeight }; })()`,
      );
      expect(box.left >= 0 && box.top >= 0 && box.right <= box.w && box.bottom <= box.h, `the menu leaves the window: ${JSON.stringify(box)}`);
      expect(low.y < box.top || low.y > box.bottom, 'the pointer is on an item it didn’t go to');
      await page.press('Escape');
      await page.waitFor(MENU_CLOSED, 'closed');
    },
  },
  {
    id: 'F69',
    name: 'Show on the whiteboard, from the list: adds a note that isn’t there, in a free place in the middle, selected; one that is there only moves into view; undone with Ctrl+Z, and never shown again by itself',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Shown one');
      await newNote(page, 'E2E Shown two');
      await sleep(SAVE_MS);
      const show = async (name: string) => {
        await rightClickAt(page, await rowCenter(page, name));
        await pickItem(page, 'Show on the whiteboard');
        await page.waitFor(`!!document.querySelector('.canvas-viewport')`, 'the whiteboard');
        await page.waitFor(await cardExpr(name), `“${name}” on the board`);
      };
      const offCenter = (name: string) =>
        page.evaluate<number>(`(() => {
          const c = [...document.querySelectorAll('.board-node')].find((n) => n.textContent.includes(${JSON.stringify(name)}))?.getBoundingClientRect();
          const b = document.querySelector('.canvas-viewport').getBoundingClientRect();
          return c ? Math.hypot(c.left + c.width / 2 - b.left - b.width / 2, c.top + c.height / 2 - b.top - b.height / 2) : 1e6;
        })()`);
      const centered = (name: string) => eventually(() => offCenter(name), (d) => d < 3, (d) => `“${name}” is ${Math.round(d)} px from the middle`);
      const toast = (text: string) => page.waitFor(`document.querySelector('.toast')?.textContent.startsWith(${JSON.stringify(text)})`, `the toast “${text}”`);

      await show('E2E Shown one');
      await toast('Added “E2E Shown one” to the board');
      await centered('E2E Shown one');
      await page.waitFor(`document.querySelector('.board-node.active')?.textContent.includes('E2E Shown one')`, 'its card selected');
      await show('E2E Shown two');
      await centered('E2E Shown two');
      const [one, two] = [await card(page, 'E2E Shown one'), await card(page, 'E2E Shown two')];
      const apart = !one || Math.abs(one.x - two!.x) >= two!.w || Math.abs(one.y - two!.y) >= two!.h;
      expect(apart, `the second covers the first: ${JSON.stringify([one, two])}`);

      // Already there: into view, and nothing written (the next undo is still the second's adding).
      await show('E2E Shown one');
      await centered('E2E Shown one');
      await sleep(SAVE_MS);
      await page.evaluate(`document.activeElement?.blur()`);
      await page.press('z', CTRL);
      await toast('Undone: Added “E2E Shown two” to the board');
      await page.waitFor(`!(${await cardExpr('E2E Shown two')})`, 'the second off the board');

      // Shown once: opening the board again later leaves it where it was scrolled to.
      await showEditor(page);
      await showWhiteboard(page);
      await centered('E2E Shown one');
      const middle = await page.center('.canvas-viewport');
      await page.wheel(middle, 200);
      await eventually(() => offCenter('E2E Shown one'), (d) => d > 50, () => 'the board scrolled');
      await showEditor(page);
      await showWhiteboard(page);
      await sleep(300);
      expect((await offCenter('E2E Shown one')) > 50, 'the board jumped back to a note shown before');
      await page.evaluate(`document.activeElement?.blur()`);
      await page.press('z', CTRL);
      await page.waitFor(`!(${await cardExpr('E2E Shown one')})`, 'the first off the board');
      await showEditor(page);
    },
  },
  {
    id: 'F70',
    name: 'right-click in the Trash: Restore, and Delete forever… that asks first, with the focus on Cancel',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Binned');
      await sleep(SAVE_MS);
      await deleteNotes(page, ['E2E Binned']);
      await openTrash(page);
      const menuOf = async (name: string) => rightClickAt(page, await page.center('.trash-name', name));
      await menuOf('E2E Binned');
      expect((await menuItems(page)).join('|') === 'Restore|Delete forever…', 'the menu of the Trash');
      await pickItem(page, 'Restore');
      await page.waitFor(`!(${trashHas('E2E Binned')})`, 'restored');
      await closeTrash(page);
      await page.waitFor(listHas('E2E Binned'), 'the note back in the list');

      await deleteNotes(page, ['E2E Binned']);
      await openTrash(page);
      const onCancel = `document.activeElement?.textContent === 'Cancel' && !!document.activeElement.closest('.trash-list li')`;
      await menuOf('E2E Binned');
      await pickItem(page, 'Delete forever…');
      await page.waitFor(onCancel, 'asked first, the focus on Cancel');
      await page.press('Enter');
      await page.waitFor(`!document.querySelector('.trash-list .danger')`, 'given up');
      expect(await page.evaluate<boolean>(trashHas('E2E Binned')), 'Cancel deleted it');
      await page.press('F10', SHIFT); // on its button, which kept the focus
      await page.waitFor(MENU_OPEN, 'the menu from the keyboard');
      await page.press('End');
      await page.press('Enter');
      await page.waitFor(onCancel, 'asked again');
      await page.click('.trash-list .danger', 'Delete forever');
      await page.waitFor(`!(${trashHas('E2E Binned')})`, 'gone for good');
      await closeTrash(page);
    },
  },
  {
    id: 'F71',
    name: 'right-click on ⋮⋮: the block menu, with the selection left as it was and the block outlined; Esc goes back to it; an action takes the block, or all the selected ones',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Grip menu', 'one line');
      await focusBodyEnd(page);
      for (const line of ['two line', 'three line']) {
        await page.press('Enter');
        await page.type(line);
      }
      await sleep(SAVE_MS);
      const lines = () => page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} > *')].map((e) => e.textContent).join('|')`);
      const reads = (want: string, when: string) => eventually(lines, (l) => l === want, (l) => `${when}: ${l}, not ${want}`);
      const selected = () => page.evaluate<string>(`getSelection().toString()`);
      const menuOf = async (text: string) => {
        await page.hover(`${EDITOR} p`, text);
        await page.waitFor(`!!document.querySelector('.block-handle .grip')`, 'the handle');
        await rightClickAt(page, await page.center('.block-handle .grip'));
      };
      const select = (from: string, to: string) =>
        page.evaluate(`(() => {
          const line = (text) => [...document.querySelectorAll('${EDITOR} p')].find((p) => p.textContent === text).firstChild;
          document.querySelector(${JSON.stringify(EDITOR)}).focus();
          getSelection().setBaseAndExtent(line(${JSON.stringify(from)}), 0, line(${JSON.stringify(to)}), ${to.length});
        })()`);

      await select('one line', 'one line');
      await sleep(200);
      await menuOf('two line');
      const outline = await page.evaluate<boolean>(`(() => {
        const o = document.querySelector('.menu-outline')?.getBoundingClientRect();
        const b = [...document.querySelectorAll('${EDITOR} p')].find((p) => p.textContent === 'two line').getBoundingClientRect();
        return !!o && o.top <= b.top && o.bottom >= b.bottom && o.bottom < b.bottom + b.height;
      })()`);
      expect(outline, 'the block is not outlined');
      expect(!(await page.count('.ProseMirror-selectednode')), 'a right-click selected the block');
      await page.press('Escape');
      await page.waitFor(`${MENU_CLOSED} && !document.querySelector('.menu-outline') && document.activeElement === document.querySelector(${JSON.stringify(EDITOR)})`, 'back in the text');
      expect((await selected()) === 'one line', `the selection became “${await selected()}”`);

      await menuOf('two line');
      await pickItem(page, 'Duplicate');
      await reads('one line|two line|two line|three line', 'duplicated');
      await page.press('z', CTRL);
      await reads('one line|two line|three line', 'undone');

      // One of several selected lines: the menu is for them all, and they stay selected.
      await select('one line', 'two line');
      await page.waitFor(`document.querySelectorAll('${EDITOR} .block-selected').length === 2`, 'two lines selected');
      await menuOf('two line');
      await page.waitFor(`document.querySelector('${MENU} .block-menu-count')?.textContent === '2 blocks'`, 'the menu of 2 blocks');
      await page.press('Delete');
      await reads('three line', 'both deleted');
      await page.press('z', CTRL);
      await reads('one line|two line|three line', 'both back');
    },
  },
  {
    id: 'F72',
    name: 'right-click on a [[ ]] link: inspect, open or remove it, with the cursor left where it was; from the Menu key on a selected link; the system’s menu in the text and inside a longer selection; Ctrl+Z brings a removed link back, apart from what is typed right after',
    platforms: BOTH,
    async run({ page }) {
      const CHIP = `${EDITOR} .relation-chip`;
      const inspector = `(document.querySelector('.inspector-pane')?.innerText ?? '')`;
      const line = () => page.evaluate<string>(`document.querySelector('${EDITOR} p').textContent`);
      const reads = (want: string, when: string) => eventually(line, (l) => l === want, (l) => `${when}: “${l}”, not “${want}”`);
      const inEditor = `document.activeElement === document.querySelector(${JSON.stringify(EDITOR)})`;
      /** A right-click there, as the page sees it: whether the system's menu would open (it can't be driven). */
      const systemsMenu = (selector: string) =>
        page.evaluate<boolean>(`(() => {
          const r = document.querySelector(${JSON.stringify(selector)}).getClientRects()[0];
          const at = { bubbles: true, cancelable: true, button: 2, clientX: r.left + 3, clientY: r.top + r.height / 2 };
          return document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent('contextmenu', at));
        })()`);

      await newNote(page, 'E2E Linked to', 'target body');
      await newNote(page, 'E2E Link menu');
      await focusBodyEnd(page);
      await page.type('see [[E2E Linked to');
      await pickSuggestion(page, 'E2E Linked to');
      await page.type('after');
      await page.waitFor(chipsAre(['E2E Linked to']), 'the link');
      await page.waitFor(`${inspector}.includes('E2E Linked to')`, 'the link in the Inspector');
      await sleep(SAVE_MS);

      // It only asks: the cursor, the note and the Inspector stay, and the link is outlined.
      await page.press('Home');
      await rightClickAt(page, await page.center(CHIP));
      expect((await menuItems(page)).join('|') === 'Inspect link|Open the note|Remove link', `offered: ${(await menuItems(page)).join('|')}`);
      const outlined = await page.evaluate<boolean>(`(() => {
        const o = document.querySelector('.menu-outline')?.getBoundingClientRect(), c = document.querySelector('${CHIP}').getClientRects()[0];
        return !!o && Math.abs(o.left + 2 - c.left) < 2 && Math.abs(o.right - 2 - c.right) < 2 && o.top <= c.top && o.bottom >= c.bottom;
      })()`);
      expect(outlined, 'the link is not outlined');
      expect(!(await page.evaluate<boolean>(`${inspector}.includes('+ Add node')`)), 'a right-click inspected the link');
      await page.press('Escape');
      await page.waitFor(`${MENU_CLOSED} && !document.querySelector('.menu-outline') && ${inEditor}`, 'back in the text');
      await page.type('I ');
      await reads('I see E2E Linked to after', 'typed where the cursor was');

      // From the keyboard, on the selected link: beside it, and Enter inspects it.
      await page.press('End');
      for (let i = 0; i < ' after'.length + 1; i++) await page.press('ArrowLeft');
      await page.waitFor(`!!document.querySelector('${CHIP}.is-selected')`, 'the link selected');
      await page.press('ContextMenu');
      await page.waitFor(MENU_OPEN, 'the menu of the Menu key');
      const gap = await page.evaluate<number>(`document.querySelector('${MENU}').getBoundingClientRect().top - document.querySelector('${CHIP}').getBoundingClientRect().bottom`);
      expect(gap >= 0 && gap < 12, `the menu opens ${gap} px below the link`);
      await page.press('Enter');
      await page.waitFor(`${MENU_CLOSED} && ${inspector}.includes('+ Add node')`, 'the link in the Inspector, by the menu’s first item');

      // Text keeps the system's menu, and so does a link inside a longer selection.
      await focusBodyEnd(page);
      expect(await systemsMenu(`${EDITOR} p`), 'the text lost the system’s menu');
      await page.press('a', CTRL);
      await sleep(100);
      expect(await systemsMenu(CHIP), 'a selected link lost the system’s menu');
      expect(await page.evaluate<boolean>(MENU_CLOSED), 'our menu over the system’s');

      // Remove, then Ctrl+Z with no click between: that link, not what was typed before it, nor in the title,
      // which has the focus as the menu opens.
      await focusBodyEnd(page);
      await page.type('!');
      await page.click('.editor-pane .title-input');
      await rightClickAt(page, await page.center(CHIP));
      await pickItem(page, 'Remove link');
      await reads('I see  after!', 'removed');
      await page.waitFor(`!document.querySelector('.inspector-pane .connection-target')`, 'the link gone after the save');
      await page.waitFor(inEditor, 'the focus in the note');
      await page.press('z', CTRL);
      await reads('I see E2E Linked to after!', 'one Ctrl+Z');

      // Typed at once where the link was: a step of its own, however fast, both ways.
      await page.press('End');
      for (let i = 0; i < ' after!'.length + 1; i++) await page.press('ArrowLeft');
      await page.waitFor(`!!document.querySelector('${CHIP}.is-selected')`, 'the link selected again');
      await page.press('ContextMenu');
      await pickItem(page, 'Remove link');
      await page.type('x');
      await reads('I see x after!', 'typed where the link was');
      await page.press('z', CTRL);
      await reads('I see  after!', 'Ctrl+Z after typing where a removed link was');
      await page.press('z', CTRL);
      await reads('I see E2E Linked to after!', 'a second Ctrl+Z');
      await page.press('y', CTRL);
      await reads('I see  after!', 'Ctrl+Y');
      await page.press('y', CTRL);
      await reads('I see x after!', 'a second Ctrl+Y');
      await page.press('z', CTRL);
      await page.press('z', CTRL);
      await reads('I see E2E Linked to after!', 'both undone again');
      await sleep(SAVE_MS);
      await rightClickAt(page, await page.center(CHIP));
      await page.evaluate(`document.querySelector('${EDITOR}').editor.commands.setContent('<p>replaced</p>')`); // as another window's save would
      await page.waitFor(MENU_CLOSED, 'closed with its link');
      await page.evaluate(`document.querySelector('${EDITOR}').editor.commands.undo()`);
      await reads('I see E2E Linked to after!', 'put back');
      expect(await page.evaluate<boolean>(MENU_CLOSED), 'the menu opened again by itself');

      // Track the exact outer relation, since its name may match the note it links to.
      const { relationId: outer, targetId } = await page.evaluate<{ relationId: string; targetId: string }>(
        `({ ...document.querySelector('${CHIP}').dataset })`,
      );
      const listed = `(${SCROLL_LIST})((rows) => rows.some(row => row.dataset.entity === ${JSON.stringify(outer)}))`;
      expect(!(await page.evaluate<boolean>(listed)), 'a bare link appeared in All');

      // In the Inspector's small editor too; and Open.
      await rightClickAt(page, await page.center(CHIP));
      await pickItem(page, 'Inspect link');
      const SMALL = '.inspector-pane .ProseMirror';
      await page.click(SMALL);
      await page.type('[[E2E Linked to');
      await pickSuggestion(page, 'E2E Linked to');
      await page.waitFor(`!!document.querySelector('${SMALL} .relation-chip')`, 'a link in the link’s own notes');
      await page.waitFor(listed, 'the outer link promoted by chip-only notes in All');
      await rightClickAt(page, await page.center(`${SMALL} .relation-chip`));
      await pickItem(page, 'Open the note');
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Linked to'`, 'the note at the other end');

      // Its note gone for good: nothing to open, and the rest still works.
      await selectNote(page, 'E2E Link menu');
      // Both rows read “E2E Linked to”. Scroll to and delete only the target.
      await page.waitFor(`(${SCROLL_LIST})((rows) => {
        const row = rows.find(r => r.dataset.entity === ${JSON.stringify(targetId)});
        row?.scrollIntoView({ block: 'nearest' });
        return !!row;
      })`, 'the target note in All');
      const removeTarget = `li[data-entity="${targetId}"] [aria-label="Delete E2E Linked to"]`;
      await page.hover(removeTarget);
      await page.click(removeTarget);
      await page.waitFor(`!document.querySelector('${removeTarget}')`, 'the target deleted');
      await emptyTrash(page, ['E2E Linked to']);
      await page.waitFor(chipsAre(['Missing note']), 'a broken link');
      await rightClickAt(page, await page.center(CHIP));
      expect(await page.evaluate<boolean>(`[...document.querySelectorAll('${MENU} button')].map((b) => b.disabled).join() === 'false,true,false'`), 'Open is offered for a note that is gone');
      await pickItem(page, 'Remove link');
      await reads('I see  after!', 'the broken link removed');
      await sleep(SAVE_MS);
      await reload(page);
      await page.waitFor(listed, 'the same promoted link in All after target purge and Remove link');
    },
  },
  {
    id: 'F73',
    name: 'right-click on the whiteboard: a card, a line, a hub and the board itself, each with its menu, selecting nothing; add here, show hidden members, hide and delete with their undo; closed by a pan or a zoom, and none during a drag',
    platforms: BOTH,
    async run({ page }) {
      const toastSays = (text: string) => page.waitFor(`document.querySelector('.toast')?.textContent.startsWith(${JSON.stringify(text)})`, `the toast “${text}”`);
      const title = `document.querySelector('.editor-pane .title-input')?.value`;
      const inspected = (text: string) => page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes(${JSON.stringify(text)})`, `“${text}” in the Inspector`);
      for (const name of ['E2E Board three', 'E2E Board two']) await newNote(page, name);
      await newNote(page, 'E2E Board one');
      await focusBodyEnd(page);
      await page.type('[[E2E Board two');
      await pickSuggestion(page, 'E2E Board two');
      await sleep(SAVE_MS);

      await showWhiteboard(page);
      const middle = await page.center('.canvas-viewport');
      await toBareBoard(page);
      await dropOnBoard(page, 'E2E Board one', { x: 0, y: -170 });
      await dropOnBoard(page, 'E2E Board two', { x: 0, y: 90 });
      await page.clickAt(await rowCenter(page, 'E2E Board three'));
      await inspected('E2E Board three');
      await sleep(SAVE_MS);
      const boardMenu = async (at: { x: number; y: number }, items: string, what: string) => {
        await rightClickAt(page, at);
        const offered = (await menuItems(page)).join('|');
        expect(offered === items, `${what} offers ${offered}`);
      };
      const menuOf = async (name: string, items: string) => boardMenu((await holdOf(page, name)).grip, items, `the card “${name}”`);
      const CARD = 'Open|Show in the Inspector|Link to…|Remove from the board|Delete the note';

      // A card: only asked about. Esc leaves the focus on it, and the Menu key asks again.
      await menuOf('E2E Board one', CARD);
      expect((await page.text('.board-node.menu-target')).includes('E2E Board one'), 'the card is not outlined');
      expect(!(await page.count('.board-node.active')), 'a right-click selected the card');
      await page.press('Escape');
      await page.waitFor(`${MENU_CLOSED} && document.activeElement?.classList.contains('board-node')`, 'the focus on the card');
      await page.press('ContextMenu');
      await page.waitFor(MENU_OPEN, 'the menu of the Menu key');
      const below = await page.evaluate<number>(`document.querySelector('${MENU}').getBoundingClientRect().top - document.querySelector('.board-node.menu-target').getBoundingClientRect().bottom`);
      expect(below >= 0 && below < 12, `the menu opens ${below} px below the card`);
      await page.press('ArrowDown');
      await page.press('Enter');
      await page.waitFor(`document.querySelector('.board-node.active')?.textContent.includes('E2E Board one')`, 'the card selected');

      // A pan or a zoom under it closes it; Zoom to 100% from the board's own menu.
      const zoom = () => page.text('.zoom-level');
      await menuOf('E2E Board one', CARD);
      await page.wheel(middle, 40);
      await page.waitFor(MENU_CLOSED, 'closed by a pan');
      await menuOf('E2E Board one', CARD);
      await page.wheel(middle, 100, CTRL);
      await page.waitFor(MENU_CLOSED, 'closed by a zoom');
      expect((await zoom()) !== '100%', 'the wheel did not zoom');
      const bare = () =>
        page.evaluate<{ x: number; y: number }>(`(() => {
          const r = document.querySelector('.canvas-viewport').getBoundingClientRect();
          for (let y = r.bottom - 60; y > r.top + 60; y -= 30) for (let x = r.left + 110; x < r.right - 110; x += 30) {
            // Room for a card there.
            const free = [[0, 0], [-100, -38], [100, -38], [-100, 38], [100, 38], [0, 38], [0, -38]].every(([dx, dy]) => document.elementFromPoint(x + dx, y + dy)?.matches('.canvas-viewport, .canvas-world, .canvas-edges'));
            if (free) return { x, y };
          }
          throw new Error('no bare board');
        })()`);
      const SPACE = 'New note here|Add the selected note here|Fit|Zoom to 100%';
      await boardMenu(await bare(), SPACE, 'the board');
      expect(await page.evaluate<boolean>(`document.querySelectorAll('${MENU} button')[1].disabled`), 'a note already on the board can be added');
      const k = Number.parseInt(await zoom()) / 100;
      const zoomed = (await card(page, 'E2E Board one'))!;
      await pickItem(page, 'Zoom to 100%');
      await eventually(zoom, (z) => z === '100%', (z) => `the zoom is ${z}`);
      // Around the middle of the view: far from the board's origin, all of it was thrown out of sight.
      const wanted = middle.y + (zoomed.y - middle.y) / k;
      await eventually(() => card(page, 'E2E Board one'), (c) => !!c && Math.abs(c.y - wanted) < 6, (c) => `after the zoom the card is at ${JSON.stringify(c)}, not at y ${wanted}`);

      // Add here: where the click was, not in the middle.
      await page.clickAt(await rowCenter(page, 'E2E Board three'));
      await inspected('E2E Board three');
      const spot = await bare();
      await boardMenu(spot, SPACE, 'the board');
      await pickItem(page, 'Add the selected note here');
      await eventually(() => card(page, 'E2E Board three'), (c) => !!c && Math.abs(c.x + c.w / 2 - spot.x) < 3 && Math.abs(c.y + c.h / 2 - spot.y) < 3, (c) => `added at ${JSON.stringify(c)}, not at ${JSON.stringify(spot)}`);
      await sleep(SAVE_MS);

      // None during a drag, which it calls off (F93): the card is back, and stays there.
      const { grip, card: from } = await holdOf(page, 'E2E Board three');
      const mid = { x: grip.x + 10, y: grip.y - 20 };
      await page.mouse('mousePressed', grip, { buttons: 1 });
      await page.mouse('mouseMoved', mid, { buttons: 1 });
      await page.mouse('mousePressed', mid, { button: 'right', buttons: 3 });
      await page.mouse('mouseReleased', mid, { button: 'right', buttons: 1 });
      await sleep(200);
      expect(await page.evaluate<boolean>(MENU_CLOSED), 'a menu opened during a drag');
      await page.mouse('mouseMoved', { x: grip.x + 20, y: grip.y - 40 }, { buttons: 1 });
      await page.mouse('mouseReleased', { x: grip.x + 20, y: grip.y - 40 }, { buttons: 0 });
      await eventually(() => card(page, 'E2E Board three'), (c) => !!c && Math.abs(c.x - from.x) < 3 && Math.abs(c.y - from.y) < 3, (c) => `a called-off drag went from ${JSON.stringify(from)} to ${JSON.stringify(c)}`);
      await sleep(SAVE_MS);

      // The Menu key asks about the card with the focus, even one that another covers.
      await holdOf(page, 'E2E Board one');
      const { grip: low } = await holdOf(page, 'E2E Board three');
      const under = (await card(page, 'E2E Board one'))!; // where it is after the other was brought into view
      const high = { x: under.x + under.w / 2, y: under.y + 12 };
      await page.pointerDrag(low, high);
      await sleep(SAVE_MS);
      const covered = await page.evaluate<string>(`(() => {
        const cards = ['E2E Board one', 'E2E Board three'].map((name) => [...document.querySelectorAll('.board-node')].find((n) => n.querySelector('.card-title')?.textContent === name));
        const r = cards[0].getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2).closest('.board-node');
        const under = cards.find((c) => c !== top);
        if (!cards.includes(top)) throw new Error('neither card is on top');
        under.focus();
        return under.querySelector('.card-title').textContent;
      })()`);
      await page.press('ContextMenu');
      await page.waitFor(MENU_OPEN, 'the menu of the covered card');
      expect((await page.text('.board-node.menu-target .card-title')) === covered, 'the menu is for the card on top');
      await page.press('Escape');
      await page.press('z', CTRL); // the focus is on a card: the move is undone
      await toastSays('Undone: Moved “E2E Board three”');
      await eventually(() => card(page, 'E2E Board three'), (c) => !!c && Math.abs(c.y + 12 - low.y) < 3, () => 'the move undone');

      // The line between the two: its relation. Titled, it can be a hub.
      const lineAt = () =>
        page.evaluate<{ x: number; y: number }>(`(() => {
          const box = (name) => [...document.querySelectorAll('.board-node')].find((n) => n.textContent.includes(name)).getBoundingClientRect();
          const a = box('E2E Board one'), b = box('E2E Board two');
          const near = [...document.querySelectorAll('.edge-label.link > button:first-child')].map((e) => e.getBoundingClientRect()).map((r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 }));
          const mid = { x: (a.left + a.right + b.left + b.right) / 4, y: (a.top + a.bottom + b.top + b.bottom) / 4 };
          return near.sort((p, q) => Math.hypot(p.x - mid.x, p.y - mid.y) - Math.hypot(q.x - mid.x, q.y - mid.y))[0];
        })()`);
      await holdOf(page, 'E2E Board one');
      await boardMenu(await lineAt(), 'Show in the Inspector|Open', 'a bare link');
      expect((await page.count('.edge-label.menu-target')) === 1, 'the line’s label is not outlined');
      await pickItem(page, 'Show in the Inspector');
      await inspected('+ Add node');
      await page.click('.inspector-pane .title-input');
      await page.type('E2E Board link');
      await page.waitFor(`[...document.querySelectorAll('.edge-label.link')].some((e) => e.textContent.includes('E2E Board link'))`, 'the line’s title');
      await sleep(SAVE_MS);
      await boardMenu(await lineAt(), 'Show in the Inspector|Open|Show as a hub card|Delete the link', 'a titled link');
      await pickItem(page, 'Show as a hub card');
      await page.waitFor(`[...document.querySelectorAll('.board-node.hub')].some((n) => n.textContent.includes('E2E Board link'))`, 'the hub');
      await menuOf('E2E Board link', 'Open|Show in the Inspector|Remove from the board|Delete the relation');
      await pickItem(page, 'Remove from the board');
      await toastSays('Removed “E2E Board link” from the board');

      // A member that isn't on the board: shown from the hub's menu. Then hidden, and back.
      await newNote(page, 'E2E Board four');
      await sleep(SAVE_MS);
      await showWhiteboard(page);
      await page.clickAt(await lineAt());
      await inspected('+ Add node');
      await page.click('[aria-label="Node to add"]');
      await page.type('E2E Board four');
      await pickSuggestion(page, 'E2E Board four');
      await page.click('.add-member button[type="submit"]');
      const HUB = 'Show in the Inspector|Show the hidden member|Hide on the board|Delete the relation';
      await page.waitFor(`[...document.querySelectorAll('.board-node.hub')].some((n) => n.textContent.includes('+1 hidden'))`, 'the hub with a member off the board');
      await menuOf('E2E Board link', `Open|${HUB}`);
      await pickItem(page, 'Show the hidden member');
      await page.waitFor(await cardExpr('E2E Board four'), 'the hidden member shown');
      await sleep(SAVE_MS);
      await menuOf('E2E Board link', 'Open|Show in the Inspector|Hide on the board|Delete the relation');
      await pickItem(page, 'Hide on the board');
      await toastSays('Hid “E2E Board link” on the board');
      await page.waitFor(`!(${await cardExpr('E2E Board link')})`, 'the hub hidden');
      await clickUndo(page);
      await page.waitFor(await cardExpr('E2E Board link'), 'the hub back');
      await sleep(SAVE_MS);

      // Delete, from a card: to the Trash, its card gone with it, and both back with Undo, in the same place.
      const { card: was } = await holdOf(page, 'E2E Board four');
      await menuOf('E2E Board four', CARD);
      await pickItem(page, 'Delete the note');
      await toastSays('Deleted “E2E Board four”');
      await page.waitFor(`!(${await cardExpr('E2E Board four')})`, 'its card gone');
      await page.waitFor(listLacks('E2E Board four'), 'gone from the list');
      await clickUndo(page);
      await eventually(() => card(page, 'E2E Board four'), (c) => !!c && Math.abs(c.x - was.x) < 3 && Math.abs(c.y - was.y) < 3, (c) => `back at ${JSON.stringify(c)}, not ${JSON.stringify(was)}`);

      // What it is for goes while it is open: closed, for good.
      await sleep(SAVE_MS);
      await menuOf('E2E Board four', CARD);
      await page.evaluate(`[...document.querySelectorAll('.toast button')].find((b) => b.textContent === 'Redo').click()`);
      await page.waitFor(MENU_CLOSED, 'closed with its card');
      await clickUndo(page);
      await page.waitFor(await cardExpr('E2E Board four'), 'back again');
      expect(await page.evaluate<boolean>(MENU_CLOSED), 'the menu opened again by itself');

      await menuOf('E2E Board one', CARD);
      await pickItem(page, 'Open');
      await page.waitFor(`${title} === 'E2E Board one'`, 'the note in the editor');

      // Fit: every card in view. Then again without this flow's, so the others' are where the next flows find them.
      const fit = async () => {
        await showWhiteboard(page);
        await boardMenu(await bare(), SPACE, 'the board');
        await pickItem(page, 'Fit');
        const outside = `(() => {
          const v = document.querySelector('.canvas-viewport').getBoundingClientRect();
          return [...document.querySelectorAll('.board-node')].filter((n) => { const r = n.getBoundingClientRect(); return r.left < v.left || r.right > v.right || r.top < v.top || r.bottom > v.bottom; }).length;
        })()`;
        await page.waitFor(`${outside} === 0`, 'every card in view');
      };
      await fit();
      await page.waitFor(await cardExpr('E2E Board one'), 'this flow’s cards in view');
      await showEditor(page);
      await deleteNotes(page, ['E2E Board one', 'E2E Board two', 'E2E Board three', 'E2E Board four']);
      await fit();
    },
  },
  {
    id: 'F74',
    name: 'right-click in the Inspector: a backlink, a member, an N-ary relation and a member in its row; open, inspect, show the linked block, rename a role, remove a member with its undo; a role’s field keeps the system’s menu',
    platforms: BOTH,
    async run({ page }) {
      const PANE = '.inspector-pane';
      const offers = async (items: string, what: string) => {
        const offered = (await menuItems(page)).join('|');
        expect(offered === items, `${what} offers ${offered}`);
      };
      const members = (n: number) => page.waitFor(`document.querySelectorAll('${PANE} .member-row').length === ${n}`, `${n} members`);
      const opened = (name: string) => page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === ${JSON.stringify(name)}`, `“${name}” in the editor`);

      await newNote(page, 'E2E Ends third');
      await newNote(page, 'E2E Ends target', 'first line');
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('second line');
      await sleep(SAVE_MS);
      await newNote(page, 'E2E Ends source');
      await focusBodyEnd(page);
      await page.type('[[E2E Ends target#second');
      await pickSuggestion(page, 'second line');
      await sleep(SAVE_MS);

      // A backlink, to one block of this note.
      await selectNote(page, 'E2E Ends target');
      await page.waitFor(`!!document.querySelector('${PANE} .connection-block')`, 'the backlink, with its block');
      await rightClickAt(page, await page.center(`${PANE} .connection-target`, 'E2E Ends source'));
      await offers('Open|Show the linked block|Inspect link', 'a backlink');
      expect((await page.count(`${PANE} .connection-row.menu-target`)) === 1, 'the backlink is not outlined');
      expect(!(await page.count(`${PANE} .member-row`)), 'a right-click inspected the link');
      await pickItem(page, 'Show the linked block');
      await page.waitFor(`document.querySelector('${EDITOR} .block-revealed')?.textContent === 'second line'`, 'the linked block shown');

      // From the keyboard, on the name: beside it. The last item inspects it.
      await page.evaluate(`document.querySelector('${PANE} .connection-target').focus()`);
      await page.press('ContextMenu');
      await page.waitFor(MENU_OPEN, 'the menu of the Menu key');
      await page.press('End');
      await page.press('Enter');
      await members(2);

      // A bare link's members: its role renamed from the menu, which upgrades it.
      await rightClickAt(page, await page.center(`${PANE} .member-name`, 'E2E Ends source'));
      await offers('Open|Rename the role|Swap for another note…|Remove the link', 'a member of a bare link');
      await pickItem(page, 'Rename the role');
      await sleep(300);
      expect(await page.evaluate<boolean>(`document.activeElement?.getAttribute('aria-label') === 'Role of E2E Ends source'`), 'the role’s field lost the focus');
      const system = await page.evaluate<boolean>(`document.activeElement.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))`);
      expect(system && (await page.evaluate<boolean>(MENU_CLOSED)), 'the role being typed lost the system’s menu');
      await page.type('cause');
      expect(await page.evaluate<boolean>(`document.activeElement.value === 'cause'`), 'the old name was not selected, to type over');
      await page.press('Enter');
      await sleep(SAVE_MS);
      await page.waitFor(`document.querySelector('[aria-label="Role of E2E Ends source"]')?.value === 'cause'`, 'the role renamed');

      // A third member, removed from its menu, and back with Undo.
      await page.click('[aria-label="Node to add"]');
      await page.type('E2E Ends third');
      await pickSuggestion(page, 'E2E Ends third');
      await page.click('.add-member button[type="submit"]');
      await members(3);
      await rightClickAt(page, await page.center(`${PANE} .member-name`, 'E2E Ends third'));
      await offers('Open|Rename the role|Swap for another note…|Remove from the relation', 'a member of a relation');
      expect((await page.text(`${PANE} .member-row.menu-target`)).includes('E2E Ends third'), 'the member is not outlined');
      await pickItem(page, 'Remove from the relation');
      await members(2);
      await clickUndo(page);
      await members(3);
      await rightClickAt(page, await page.center(`${PANE} .member-name`, 'E2E Ends third'));
      await page.evaluate(`[...document.querySelectorAll('.toast button')].find((b) => b.textContent === 'Redo').click()`);
      await page.waitFor(MENU_CLOSED, 'closed with its member');
      await members(2);
      await clickUndo(page);
      await members(3);
      expect(await page.evaluate<boolean>(MENU_CLOSED), 'the menu opened again by itself');
      await rightClickAt(page, await page.center(`${PANE} .member-name`, 'E2E Ends third'));
      await pickItem(page, 'Open');
      await opened('E2E Ends third');

      // An N-ary relation's row, and one member in it.
      await page.waitFor(`!!document.querySelector('${PANE} .connection-row.nary')`, 'the relation it is in');
      await rightClickAt(page, await page.center(`${PANE} .connection-members button`, 'E2E Ends source'));
      await offers('Open|Inspect the relation', 'a member in a relation’s row');
      expect((await page.text(`${PANE} .menu-target`)).includes('cause'), 'that member is not outlined');
      await rightClickAt(page, await page.center(`${PANE} .connection-main`));
      await offers('Inspect the relation|Open the relation', 'a relation’s row');
      await pickItem(page, 'Inspect the relation');
      await members(3);
      await page.click(`${PANE} .back-button`);
      await rightClickAt(page, await page.center(`${PANE} .connection-members button`, 'E2E Ends source'));
      await pickItem(page, 'Open');
      await opened('E2E Ends source');
    },
  },
];
