// Taking the group of cards off the whiteboard, by Delete and by its menu (F98;
// docs/architecture/canvas.md#selecting-several).

import { CTRL, sleep, type Page } from '../cdp';
import type { Target } from '../targets';
import { PAINTED, middleOf, onLargeBoard, paintedAt } from './farBoard';
import { allAt, drag, gripOn, movedTogether, placesOf, redo, take, toast, undo } from './boardGroup';
import { A, B, C, HUB, bareAt, box, click, drawBox, focus, grouped, makeGroup, node, plain, release, select, tool, withOwnCards } from './boardSelect';
import { BOTH, MENU_CLOSED, MENU_OPEN, SAVE_MS, clickUndo, eventually, expect, holdWrites, menuItems, pickItem, rightClickAt, rowCenter, type Flow } from './helpers';

const ALL = [A, B, C, HUB];
/** The group's menu, for `n` cards, and no other item. */
const GROUP_MENU = (n: number) => [`Remove ${n} from the board`, 'Clear selection'].join(' | ');

/** Exactly these of the flow's cards and hubs are on the board. */
const onBoard = (page: Page, names: string[], what: string) => {
  const list = [...names].sort().join(', ');
  return eventually(
    () => page.evaluate<string>(`[...document.querySelectorAll('.board-node')].map((n) => n.getAttribute('aria-label')).filter((n) => ${JSON.stringify(ALL)}.includes(n)).sort().join(', ')`),
    (now) => now === list,
    (now) => `${what}: on the board are ${now || 'none'}, not ${list || 'none'}`,
  );
};
/** Nothing changes: looked at after long enough for a removal to have shown. */
async function stays(page: Page, names: string[], group: string[], what: string): Promise<void> {
  await sleep(400);
  await onBoard(page, names, what);
  await grouped(page, group, what);
}
const automatic = (page: Page, name: string) => page.evaluate<boolean>(`document.querySelector('${node(name)}').classList.contains('auto')`);
const cross = (name: string) => `.board-node[aria-label="${name}"] .node-remove`;
const onNothing = (page: Page) => page.evaluate(`document.activeElement.blur()`);
const onTheBoard = (page: Page) => page.evaluate(`document.querySelector('.canvas-viewport').focus()`);
const boardFocused = async (page: Page, what: string) => expect(await page.evaluate<boolean>(`document.activeElement.matches('.canvas-viewport')`), `the board does not have the focus after ${what}`);
/** A note of its own, off the board, for the list's ×. */
const SPARE = { id: 'e2e-f98-spare', title: 'F98 spare' };
/** A key held down: the browser says so on each repeat. */
async function repeated(page: Page, key: 'Delete' | 'Backspace'): Promise<void> {
  const code = key === 'Delete' ? 46 : 8;
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode: code, autoRepeat: true });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code });
}
/** The menu of a card, asked for with the mouse; what it offers. */
async function menuOf(page: Page, name: string): Promise<string> {
  await rightClickAt(page, await gripOn(page, name));
  return (await menuItems(page)).join(' | ');
}
async function closeMenu(page: Page): Promise<void> {
  await page.press('Escape');
  await page.waitFor(MENU_CLOSED, 'the menu closed by Escape');
}

async function byKeys({ page }: Target): Promise<void> {
  // Delete on a card of the group takes the group off, in one step with one message; the list keeps its selection.
  await makeGroup(page);
  await focus(page, B);
  await page.press('Delete');
  await onBoard(page, [C], 'Delete on a card of the group');
  await toast(page, 'Removed 2 cards from the board');
  await boardFocused(page, 'a removal by key');
  expect((await page.count('.toast')) === 1, `${await page.count('.toast')} messages for one removal`);
  expect((await page.text('.item-row.selected .entity-name')) === A, 'the removal changed what the list has selected');
  // The card that had the focus is gone: the keys work all the same. One step brings all back, and the group.
  await undo(page);
  await onBoard(page, ALL, 'one Ctrl+Z after the removal');
  await grouped(page, [A, B], 'after the undo');
  await redo(page);
  await onBoard(page, [C], 'the redo of the removal');
  await clickUndo(page);
  await onBoard(page, ALL, 'Undo in the message');
  await grouped(page, [A, B], 'after Undo in the message');

  // On the board itself, with Backspace. On nothing the key does nothing: something done in the list or the
  // Inspector can leave the focus there.
  await onNothing(page);
  await page.press('Delete');
  await page.press('Backspace');
  await stays(page, ALL, [A, B], 'Delete on nothing');
  await onTheBoard(page);
  await page.press('Backspace');
  await onBoard(page, [C], 'Backspace on the board');
  await undo(page);
  await grouped(page, [A, B], 'after the undo of Backspace');

  // A card outside the group goes alone, and the group stays.
  await focus(page, C);
  await page.press('Delete');
  await onBoard(page, [A, B, HUB], 'Delete on a card outside the group');
  await grouped(page, [A, B], 'after Delete on another card');
  await toast(page, `Removed “${C}” from the board`);
  await undo(page);
  await onBoard(page, ALL, 'the undo of one card');

  // On a button or in a field the key is what it was: nothing leaves the board.
  await makeGroup(page);
  for (const [where, selector] of [['a card’s ×', cross(A)], ['a button of the toolbar', '.zoom-level'], ['the search field', '.list-pane input[type="search"]']]) {
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    expect(await page.evaluate<boolean>(`document.activeElement.matches(${JSON.stringify(selector)})`), `${where} did not take the focus`);
    await page.press('Delete');
    await page.press('Backspace');
    await stays(page, ALL, [A, B], `Delete on ${where}`);
  }

  // × on a row of the list takes its row with it, and the focus: the group is not the next key's.
  await page.clickAt(await rowCenter(page, SPARE.title));
  await makeGroup(page);
  await page.mouse('mouseMoved', await rowCenter(page, SPARE.title), { button: 'none' });
  await page.click(`[aria-label="Delete ${SPARE.title}"]`);
  await page.waitFor(`!document.querySelector('[aria-label="Delete ${SPARE.title}"]')`, 'the row gone');
  expect(await page.evaluate<boolean>(`document.activeElement === document.body`), 'the focus did not fall on nothing');
  await page.press('Delete');
  await stays(page, ALL, [A, B], 'Delete after × on a row of the list');
  await undo(page);

  // A held key takes nothing off.
  for (const where of ['a card of the group', 'the board']) {
    if (where === 'the board') await onTheBoard(page);
    else await focus(page, A);
    await repeated(page, 'Delete');
    await repeated(page, 'Backspace');
    await stays(page, ALL, [A, B], `a held Delete on ${where}`);
  }

  // After a box the focus is on the board. While one is drawn, the key does nothing.
  await page.click(tool('Select'));
  await box(page, [-260, -170], [250, -100]);
  await grouped(page, [A, B], 'a box');
  const corner = await drawBox(page, [-260, -170], [-200, -100]);
  await page.press('Delete');
  await sleep(400);
  await onBoard(page, ALL, 'Delete while a box is drawn');
  await page.press('Escape');
  await release(page, corner);
  await grouped(page, [A, B], 'the box called off');
  expect(await page.evaluate<boolean>(`document.activeElement.matches('.canvas-viewport')`), 'the board does not have the focus after a box');
  await page.press('Delete');
  await onBoard(page, [C], 'Delete after a box');
  await undo(page);
  await grouped(page, [A, B], 'after the undo of a removal after a box');
  await page.click(tool('Move view'));

  // Nor while the group is being dragged.
  await focus(page, A);
  const to = await take(page, A, { x: 20, y: 25 });
  await page.press('Delete');
  await sleep(400);
  await onBoard(page, ALL, 'Delete while the group is dragged');
  await page.press('Escape');
  await release(page, to);
  await stays(page, ALL, [A, B], 'the drag called off');

  // × is for its own card, in the group or not.
  await click(page, C, CTRL);
  await grouped(page, [A, B, C], 'a third card');
  const at = await page.center(cross(A));
  await page.mouse('mouseMoved', at, { button: 'none' });
  expect(await page.evaluate<boolean>(`!!document.elementFromPoint(${at.x}, ${at.y})?.closest(${JSON.stringify(cross(A))})`), 'a click for the × would land elsewhere');
  await page.clickAt(at);
  await onBoard(page, [B, C, HUB], '× on a card of the group');
  await boardFocused(page, '×');
  await grouped(page, [B, C], 'after ×');
  await undo(page);
  await grouped(page, [A, B, C], 'after the undo of ×');

  // Ctrl+A works with the card that had the focus gone.
  await makeGroup(page);
  await focus(page, A);
  await page.press('Delete');
  await onBoard(page, [C], 'the last removal by key');
  await page.press('a', CTRL);
  await page.waitFor(`document.querySelector('${node(C)}').classList.contains('active')`, 'Ctrl+A after the removal');
  await page.press('Escape');
  await undo(page);
  await onBoard(page, ALL, 'and its undo');
}

async function withHub({ page }: Target): Promise<void> {
  // An automatic hub taken off with a member is hidden: its other two members would bring it straight back.
  await select(page, B);
  await click(page, HUB, CTRL);
  await grouped(page, [B, HUB], 'a card and the automatic hub');
  await page.press('Delete');
  await onBoard(page, [A, C], 'a member and its automatic hub');
  await toast(page, 'Removed 2 cards from the board');
  await undo(page);
  await onBoard(page, ALL, 'the undo of a member and its hub');
  await grouped(page, [B, HUB], 'after that undo');
  expect(await automatic(page, HUB), 'the hub is not automatic again');
  await redo(page);
  await onBoard(page, [A, C], 'its redo');
  await undo(page);
  await onBoard(page, ALL, 'and its undo');

  // All three members and the hub at once.
  await select(page, A);
  for (const name of [B, C, HUB]) await click(page, name, CTRL);
  await grouped(page, ALL, 'every card');
  await page.press('Delete');
  await onBoard(page, [], 'all the members and their hub');
  await undo(page);
  await onBoard(page, ALL, 'the undo of all of them');
  expect(await automatic(page, HUB), 'the hub is not automatic after all came back');

  // A placed hub (a drag pins it) is hidden too, and comes back where it was.
  await select(page, A);
  const before = await placesOf(page, [HUB]);
  await drag(page, HUB, { x: 40, y: -30 });
  const placed = await movedTogether(page, before, [HUB], 'the drag that places the hub');
  await sleep(SAVE_MS);
  await select(page, A);
  await click(page, HUB, CTRL);
  await grouped(page, [A, HUB], 'a card and the placed hub');
  await page.press('Delete');
  await onBoard(page, [B, C], 'a member and its placed hub');
  await undo(page);
  await onBoard(page, ALL, 'the undo of a member and its placed hub');
  await allAt(page, placed, 'the placed hub, back');
  expect(!(await automatic(page, HUB)), 'the hub came back automatic');
  await undo(page); // the drag
  await page.waitFor(`document.querySelector('${node(HUB)}').classList.contains('auto')`, 'the hub automatic again');
}

async function saving({ page, platform }: Target): Promise<void> {
  const cards = await placesOf(page, [A, B]);

  // A move not yet saved, then the removal: each is undone on its own, and the move is in what comes back.
  await makeGroup(page);
  let letGo = await holdWrites(page, platform);
  await drag(page, A, { x: 15, y: 20 });
  const moved = await movedTogether(page, cards, [A, B], 'the move before the removal');
  await page.press('Delete');
  await sleep(150);
  await letGo();
  await onBoard(page, [C], 'a removal after a move still being saved');
  await sleep(SAVE_MS);
  await undo(page);
  await onBoard(page, ALL, 'the undo of that removal');
  await allAt(page, moved, 'the cards back where they had been moved to');
  await sleep(SAVE_MS);
  await undo(page);
  await allAt(page, cards, 'the undo of the move');
  await sleep(SAVE_MS);

  // Delete twice while the removal is still being saved: it is asked for once, and one Ctrl+Z is all of it.
  await makeGroup(page);
  letGo = await holdWrites(page, platform);
  await focus(page, A);
  await page.press('Delete');
  await sleep(150);
  await page.press('Delete');
  await sleep(150);
  await letGo();
  await onBoard(page, [C], 'Delete twice');
  await sleep(SAVE_MS);
  await undo(page);
  await onBoard(page, ALL, 'one Ctrl+Z after Delete twice');
  await sleep(SAVE_MS);

  // The group's menu while the removal of one of its cards is being saved: that one is left out.
  await makeGroup(page);
  await click(page, C, CTRL);
  await grouped(page, [A, B, C], 'three cards, one to be taken off');
  letGo = await holdWrites(page, platform);
  await page.evaluate(`document.querySelector(${JSON.stringify(cross(C))}).click()`);
  await sleep(150);
  await menuOf(page, A);
  await pickItem(page, 'Remove 3 from the board');
  await sleep(150);
  await letGo();
  await onBoard(page, [], 'the menu after × still being saved'); // the automatic hub goes with its members
  await toast(page, 'Removed 2 cards from the board');
  await sleep(SAVE_MS);
  await undo(page);
  await onBoard(page, [A, B, HUB], 'the undo of the menu’s removal');
  await sleep(SAVE_MS);
  await undo(page);
  await onBoard(page, ALL, 'the undo of ×');
  await sleep(SAVE_MS);

  // A removal not yet saved, then a move of the same cards: the move is refused, and the removal stands.
  await makeGroup(page);
  letGo = await holdWrites(page, platform);
  await focus(page, A);
  await page.press('Delete');
  await sleep(150);
  await drag(page, A, { x: 15, y: 20 });
  await letGo();
  await onBoard(page, [C], 'a move after a removal still being saved');
  await page.waitFor(`document.querySelector('.toast-error')?.textContent.includes('wasn’t saved')`, 'the move refused');
  await page.click('.toast-error button', 'Dismiss');
  await sleep(SAVE_MS);
  await undo(page);
  await onBoard(page, ALL, 'the undo of the removal, after a refused move');
  await allAt(page, cards, 'where they were before the removal');

  // A write that fails takes nothing off, shows the error and leaves no step: Ctrl+Z undoes the one before it.
  const c = await placesOf(page, [C]);
  await select(page, C);
  await drag(page, C, { x: -20, y: -15 });
  await movedTogether(page, c, [C], 'the step before the failure');
  await sleep(SAVE_MS);
  await makeGroup(page);
  await sleep(SAVE_MS);
  letGo = await holdWrites(page, platform);
  await focus(page, A);
  await page.press('Delete');
  await sleep(150);
  await letGo(true);
  await page.waitFor(`!!document.querySelector('.toast-error')`, 'the failed removal reported');
  await stays(page, ALL, [A, B], 'a removal that failed');
  await boardFocused(page, 'a removal that failed');
  await page.click('.toast-error button', 'Dismiss');
  await undo(page);
  await allAt(page, c, 'Ctrl+Z after a failed removal');
  await sleep(SAVE_MS);
}

async function byMenu({ page }: Target): Promise<void> {
  // By the mouse: the group's menu on its cards, a card's own on another.
  await makeGroup(page);
  let items = await menuOf(page, B);
  expect(items === GROUP_MENU(2), `the menu of a card of the group offers ${items}`);
  await closeMenu(page);
  items = await menuOf(page, C);
  expect(items.includes('Open') && items.includes('Remove from the board'), `the menu of another card offers ${items}`);
  await closeMenu(page);
  await grouped(page, [A, B], 'after both menus');
  await menuOf(page, B);
  await pickItem(page, 'Clear selection');
  await plain(page, A, 'Clear selection');
  await onBoard(page, ALL, 'Clear selection');

  await makeGroup(page);
  await menuOf(page, B);
  await pickItem(page, 'Remove 2 from the board');
  await onBoard(page, [C], 'Remove 2 from the board');
  await boardFocused(page, 'a removal by the menu');
  await toast(page, 'Removed 2 cards from the board');
  await undo(page);
  await grouped(page, [A, B], 'after the undo of the menu’s removal');

  // By the Menu key.
  await focus(page, B);
  await page.press('ContextMenu');
  await page.waitFor(MENU_OPEN, 'the menu from the Menu key');
  items = (await menuItems(page)).join(' | ');
  expect(items === GROUP_MENU(2), `the Menu key offers ${items}`);
  await page.press('Enter');
  await onBoard(page, [C], 'the removal chosen with Enter');
  await undo(page);
  await grouped(page, [A, B], 'after the undo of that');

  // The group changes while its menu is open: the menu would count wrong, and closes.
  await click(page, C, CTRL);
  await grouped(page, [A, B, C], 'three cards');
  items = await menuOf(page, A);
  expect(items === GROUP_MENU(3), `the menu of three cards offers ${items}`);
  await page.evaluate(`document.querySelector(${JSON.stringify(cross(C))}).click()`);
  await page.waitFor(MENU_CLOSED, 'the menu closed by a change of the group');
  await grouped(page, [A, B], 'after the change');
  await undo(page);
  await grouped(page, [A, B, C], 'the card back');
}

/** A painted board: the group is paint, and goes and comes back as paint. */
async function painted({ page }: Target): Promise<void> {
  await page.click('.zoom-controls button', 'Fit');
  await page.waitFor(PAINTED, 'a painted board');
  await page.click(tool('Select'));
  /** A card of the grid (farBoard.ts). */
  const grid = (n: number) => ({ x: (n % 16) * 260, y: 9000 + Math.floor(n / 16) * 150 });
  const corner = await bareAt(page, await middleOf(page, { x: -300, y: 8862 }));
  const opposite = await middleOf(page, grid(40));
  await page.mouse('mouseMoved', corner, { button: 'none' });
  await page.mouse('mousePressed', corner, { buttons: 1 });
  await page.mouse('mouseMoved', opposite, { buttons: 1 });
  await release(page, opposite);
  const selected = () => page.evaluate<number>(`parseInt(document.querySelector('.inspector-pane [role="status"]')?.textContent) || 0`);
  const count = await eventually(selected, (n) => n >= 27, (n) => `a box over 27 painted cards selected ${n}`);
  const card = await middleOf(page, grid(17));
  const paint = () => paintedAt(page, card);
  const there = () => eventually(paint, (now) => !now.endsWith(',0'), () => 'the card is not painted');
  const gone = () => eventually(paint, (now) => now.endsWith(',0'), (now) => `the card is still painted: ${now}`);
  const back = async () => {
    await undo(page);
    await toast(page, `Undone: Removed ${count} cards from the board`);
    await there();
    await eventually(selected, (n) => n === count, (n) => `${n} selected after the undo, not ${count}`);
  };
  await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
  await there();

  await page.press('Delete');
  await toast(page, `Removed ${count} cards from the board`);
  await gone();
  await back();

  await rightClickAt(page, card);
  const items = (await menuItems(page)).join(' | ');
  expect(items === GROUP_MENU(count), `the menu of a painted card of the group offers ${items}`);
  await pickItem(page, `Remove ${count} from the board`);
  await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
  await gone();
  await back();
  await sleep(SAVE_MS);
  await page.click(tool('Move view'));

  // The Menu key on the board's area: the board's menu, whatever is painted in the middle.
  const middle = await page.center('.canvas-viewport');
  const at = await middleOf(page, grid(17));
  await page.mouse('mouseMoved', corner, { button: 'none' });
  await page.mouse('mousePressed', corner, { buttons: 1 });
  await page.mouse('mouseMoved', { x: corner.x + middle.x - at.x, y: corner.y + middle.y - at.y }, { buttons: 1 });
  await release(page, { x: corner.x + middle.x - at.x, y: corner.y + middle.y - at.y });
  await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
  await eventually(() => paintedAt(page, middle), (now) => !now.endsWith(',0'), () => 'no card is painted in the middle');
  await page.evaluate(`document.querySelector('.canvas-viewport').focus()`);
  await page.press('ContextMenu');
  await page.waitFor(MENU_OPEN, 'the menu from the Menu key on the board');
  const onArea = (await menuItems(page)).join(' | ');
  expect(onArea.includes('Fit'), `the Menu key on the painted board offers ${onArea}`);
  await closeMenu(page);
}

export const boardRemoveFlows: Flow[] = [
  {
    id: 'F98',
    name: 'whiteboard: Delete or the menu takes every selected card off the board, in one write and one undo step',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      await withOwnCards(target, async () => {
        await byKeys(target);
        await withHub(target);
        await saving(target);
        await byMenu(target);
      }, [SPARE]);
      await onLargeBoard(target, () => painted(target));
    },
  },
];
