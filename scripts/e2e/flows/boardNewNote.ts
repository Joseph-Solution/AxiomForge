// "New note here" on the whiteboard, its title typed on the card (F100; docs/architecture/canvas.md#new-note-here).

import { VIEW_ID } from '../boardRows';
import { CTRL, sleep, type Page } from '../cdp';
import type { Target } from '../targets';
import { ONE, PAINTED, bring, hoverSays, middleOf, onLargeBoard, zoomTo } from './farBoard';
import { redo, undo } from './boardGroup';
import { click, node, release, select } from './boardSelect';
import { BOTH, LIST_COUNT, MENU_CLOSED, SAVE_MS, WRITE_FAILED, eventually, expect, holdWrites, listHas, listLacks, menuItems, pickItem, reload, rightClickAt, showEditor, showWhiteboard, writeRows, type Flow } from './helpers';
import { holdBoard } from './whiteboardCore';

type Point = { x: number; y: number };
type Box = Point & { w: number; h: number };

/** A part of the board nothing else is on. */
const HERE = { x: -9000, y: 5000 };
const FIELD = '.new-note input';
const VIEWPORT = '.canvas-viewport';
/** The cards made here, purged at the end. */
const made = new Set<string>();

const rectOf = (page: Page, selector: string) =>
  page.evaluate<Box>(`(({ left, top, width, height }) => ({ x: left, y: top, w: width, h: height }))(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
/** A point of the board's element, in parts of its width and height. */
async function spot(page: Page, fx: number, fy: number): Promise<Point> {
  const r = await rectOf(page, VIEWPORT);
  return { x: Math.round(r.x + r.w * fx), y: Math.round(r.y + r.h * fy) };
}
/** The same, where nothing of the board may be in the way of a press. */
async function bare(page: Page, fx: number, fy: number): Promise<Point> {
  const at = await spot(page, fx, fy);
  const hit = await page.evaluate<string>(`((e) => (!e?.closest('${VIEWPORT}') || e.closest('.board-node, .edge-label, .loop-label, .new-note') ? (e?.className || 'something else') : ''))(document.elementFromPoint(${at.x}, ${at.y}))`);
  expect(hit === '', `a press at ${fx}, ${fy} of the board would land on ${String(hit)}`);
  return at;
}

const fields = (page: Page) => page.evaluate<string>(`[...document.querySelectorAll('${FIELD}')].map((i) => i.value).join('|')`);
const inField = (page: Page) => page.evaluate<boolean>(`!!document.activeElement?.matches('${FIELD}')`);
const onBoard = (page: Page) => page.evaluate<boolean>(`!!document.activeElement?.matches('${VIEWPORT}')`);
/** The Inspector's name of what is selected. */
const inspected = (page: Page) => page.evaluate<string>(`document.querySelector('.inspected-name')?.textContent.replace(' ↗', '') ?? ''`);
const inspects = (page: Page, name: string, what: string) => eventually(() => inspected(page), (now) => now === name, (now) => `${what}: the Inspector shows "${now}", not "${name}"`);
const error = (page: Page) => page.evaluate<string>(`document.querySelector('.toast-error span')?.textContent ?? ''`);

async function noField(page: Page, what: string): Promise<void> {
  await eventually(() => page.count('.new-note'), (n) => n === 0, (n) => `${what}: ${n} fields are left`);
}

/** Chooses "New note here" at `at`: the field has the focus at once. */
async function newHere(page: Page, at: Point): Promise<void> {
  await rightClickAt(page, at);
  await pickItem(page, 'New note here');
  expect(await inField(page), 'no title field with the focus, at once, after “New note here”');
}

/** The card called `name` is there, once, and nothing stands in for it. */
async function cardIs(page: Page, name: string, what: string): Promise<void> {
  const ids = await eventually(
    () => page.evaluate<string[]>(`[...document.querySelectorAll(${JSON.stringify(node(name))})].map((n) => n.dataset.boardId)`),
    (found) => found.length === 1,
    (found) => `${what}: ${found.length} cards called "${name}"`,
  );
  made.add(ids[0]);
  await eventually(() => page.evaluate<number>(`document.querySelectorAll('.new-note:not(:has(input))').length`), (n) => n === 0, () => `${what}: the card and a stand-in for it are both shown`);
}
const noCard = (page: Page, name: string, what: string) => eventually(() => page.count(node(name)), (n) => n === 0, () => `${what}: "${name}" is on the board`);

/** A new note whose card the board has, its field still open and empty. */
async function newCard(page: Page, at: Point): Promise<void> {
  const before = await page.count('.board-node');
  await newHere(page, at);
  await eventually(() => page.count('.board-node'), (n) => n === before + 1, () => 'the new card did not come');
}

/** Ctrl+Z, and one card fewer. */
async function undoCard(page: Page): Promise<void> {
  const before = await page.count('.board-node');
  await undo(page);
  await eventually(() => page.count('.board-node'), (n) => n === before - 1, (n) => `Ctrl+Z did not take the new card away: ${before} cards, then ${n}`);
}

/** Runs `check` with writes held back, and lets them go if it fails. */
async function whileHeld({ page, platform }: Target, check: (letGo: (refuse?: boolean) => Promise<void>) => Promise<void>): Promise<void> {
  await sleep(SAVE_MS); // nothing else is left to write: the next write is the one held
  const letGo = await holdWrites(page, platform);
  await check(letGo).catch(async (failure: unknown) => {
    await page.evaluate('window.e2eLetGo?.(false)');
    throw failure;
  });
}

/** Undoes the newest step, and the card is gone: the board is bare again for the next part. */
async function takeBack(page: Page, name: string): Promise<void> {
  await undo(page);
  await noCard(page, name, 'Ctrl+Z after the field was closed');
}

async function typing(target: Target): Promise<void> {
  const { page } = target;
  const at = await bare(page, 0.5, 0.3);
  await rightClickAt(page, at);
  expect((await menuItems(page))[0] === 'New note here', `the menu of the empty board: ${await menuItems(page)}`);
  await page.press('Escape');
  await page.waitFor(MENU_CLOSED, 'the menu closed');

  await whileHeld(target, async (letGo) => {
    await newHere(page, at);
    const box = await rectOf(page, '.new-note');
    expect(Math.abs(box.x + box.w / 2 - at.x) <= 2 && Math.abs(box.y + box.h / 2 - at.y) <= 2, `the field is not where the card goes: ${JSON.stringify({ box, at })}`);
    await page.evaluate(`void (window.e2eField = document.activeElement)`);
    await page.type('F100 held');
    expect((await page.count(node('F100 held'))) === 0, 'the write was not held back');
    await letGo();
  });
  await cardIs(page, 'F100 held', 'once the write has landed');
  expect((await fields(page)) === 'F100 held', `the field's text once landed: "${await fields(page)}"`);
  expect(await page.evaluate<boolean>(`document.activeElement === window.e2eField`), 'the field lost the focus, or is another one, once the card was there');
  const [box, card] = [await rectOf(page, '.new-note'), await rectOf(page, node('F100 held'))];
  expect(Math.abs(box.x - card.x) <= 2 && Math.abs(box.y - card.y) <= 2, `the field is not on the card: ${JSON.stringify({ box, card })}`);
  await inspects(page, 'F100 held', 'the new note is selected');
  await page.type(' on');
  await cardIs(page, 'F100 held on', 'typed on after the card came');
  await inspects(page, 'F100 held on', 'the Inspector follows the field');

  // The field's keys are the field's.
  await page.press('a', CTRL);
  expect((await page.evaluate<string>(`document.querySelector('.inspector-pane [role="status"]').textContent`)) === '', 'Ctrl+A in the field selected the cards');
  await page.press('End');
  await page.type(' x');
  await page.press('ArrowLeft');
  await page.press('Delete');
  await page.press('Backspace');
  await eventually(() => fields(page), (now) => now === 'F100 held on', (now) => `the keys in the field: "${now}"`);
  await page.type('z');
  await page.press('z', CTRL);
  // The browser's own undo of the field, however far it goes; the note stays.
  await eventually(() => fields(page), (now) => now !== 'F100 held onz' && now.startsWith('F100 held'), (now) => `Ctrl+Z in the field: "${now}"`);
  await page.press('a', CTRL);
  await page.commit('F100 held on');
  await cardIs(page, 'F100 held on', 'Ctrl+Z in the field left the note');
  expect(await inField(page), 'the keys took the focus from the field');

  // A press in the field, beside its text, starts no drag or pan.
  const view = () => page.evaluate<string>(`document.querySelector('.canvas-world').style.transform`);
  const before = await view();
  const field = await rectOf(page, '.new-note');
  const corner = { x: field.x + 5, y: field.y + field.h - 5 };
  await page.pointerDrag(corner, { x: corner.x + 60, y: corner.y + 40 });
  expect((await view()) === before && (await inField(page)), `a drag in the field moved the view or took the focus: ${before} -> ${await view()}`);

  // The window left and come back to: the field has the focus still, and stands.
  await page.evaluate(`document.activeElement.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))`);
  await sleep(200);
  expect((await fields(page)) === 'F100 held on', `the window left: "${await fields(page)}"`);

  await page.press('Enter');
  await noField(page, 'Enter');
  expect(await onBoard(page), 'Enter did not give the focus to the board');
  await takeBack(page, 'F100 held on');
  await page.waitFor(listLacks('F100 held on'), 'the note in the Trash');
  await redo(page);
  await cardIs(page, 'F100 held on', 'Redo');
  await noField(page, 'Redo');
  await takeBack(page, 'F100 held on');
}

/** Enter, Escape and a click elsewhere, before the write has landed and after. */
async function closing(target: Target): Promise<void> {
  const { page } = target;
  const ways: Array<[string, () => Promise<void>]> = [
    ['Enter', () => page.press('Enter')],
    ['Escape', () => page.press('Escape')],
    ['click', async () => page.clickAt(await bare(page, 0.5, 0.85))],
  ];
  for (const [way, close] of ways) {
    const early = `F100 early ${way}`;
    await whileHeld(target, async (letGo) => {
      await newHere(page, await bare(page, 0.5, 0.3));
      await page.type(early);
      await close();
      await eventually(() => page.count(FIELD), (n) => n === 0, () => `${way} before the write landed left the field`);
      expect((await page.evaluate<string>(`document.querySelector('.new-note')?.textContent ?? ''`)) === early, `${way}: nothing stands for the card until it is there`);
      await letGo();
    });
    await cardIs(page, early, `${way} before the write landed`);
    await noField(page, `${way}: no field opens again`);
    await takeBack(page, early);

    const late = `F100 late ${way}`;
    await newCard(page, await bare(page, 0.5, 0.3));
    await page.type(late);
    await close();
    await noField(page, `${way} after the write landed`);
    await cardIs(page, late, `${way} after the write landed`);
    await takeBack(page, late);
  }
}

async function selections(target: Target): Promise<void> {
  const { page } = target;
  const [one, two, later] = ['F100 twice A', 'F100 twice B', 'F100 later'];
  await whileHeld(target, async (letGo) => {
    await newHere(page, await bare(page, 0.5, 0.2));
    await page.type(one);
    await newHere(page, await bare(page, 0.5, 0.55));
    await page.type(two);
    await letGo();
  });
  await cardIs(page, one, 'two asked for quickly');
  await cardIs(page, two, 'two asked for quickly');
  expect((await fields(page)) === two && (await inField(page)), `the second field: "${await fields(page)}"`);
  await inspects(page, two, 'the second is selected');
  await page.press('Escape');

  // A group of the two, and a search: a new note ends both.
  await select(page, one);
  await click(page, two, CTRL);
  await page.waitFor(`document.querySelector('.inspector-pane [role="status"]').textContent === '2 selected'`, 'a group of two');
  await page.click('input.search');
  await page.type('no such note');
  await newCard(page, await bare(page, 0.5, 0.85));
  await eventually(() => page.evaluate<string>(`document.querySelector('input.search').value`), (value) => value === '', (value) => `the search is left at "${value}"`);
  await eventually(() => page.evaluate<string>(`document.querySelector('.inspector-pane [role="status"]').textContent`), (s) => s === '', (s) => `the group is left: ${s}`);
  await page.press('Escape');
  await undoCard(page);

  // Something else selected while the write is held stays selected.
  await whileHeld(target, async (letGo) => {
    await newHere(page, await bare(page, 0.5, 0.85));
    await page.type(later);
    await click(page, one);
    await eventually(() => page.count(FIELD), (n) => n === 0, () => 'a click on a card left the field');
    await letGo();
  });
  await cardIs(page, later, 'a card clicked meanwhile');
  await sleep(300);
  expect((await inspected(page)) === one, `selected meanwhile, then: "${await inspected(page)}"`);

  // Ctrl+Z right after closing, before the write has landed: the note goes with its title.
  const undone = 'F100 undone';
  await whileHeld(target, async (letGo) => {
    await newHere(page, await bare(page, 0.5, 0.37));
    await page.type(undone);
    await page.press('Enter');
    await eventually(() => page.count(FIELD), (n) => n === 0, () => 'Enter before the undo left the field');
    await undo(page);
    await letGo();
  });
  await noCard(page, undone, 'Ctrl+Z before the write landed');
  await noField(page, 'Ctrl+Z before the write landed');
  await redo(page);
  await cardIs(page, undone, 'Redo brings the title back');
}

async function failures(target: Target): Promise<void> {
  const { page } = target;
  const kept = 'F100 before';
  await newCard(page, await bare(page, 0.5, 0.2));
  await page.type(kept);
  await page.press('Enter');
  await noField(page, 'Enter');
  await cardIs(page, kept, 'kept');
  await page.waitFor(listHas(kept), 'kept in the list');
  const [cardsBefore, notesBefore] = [await page.count('.board-node'), await page.evaluate<number>(LIST_COUNT)];

  const named = (text: string) => `“${text}” wasn’t saved: the note couldn’t be created.`;
  for (const [text, closed] of [['F100 lost', false], ['F100 left', true], ['', false]] as const) {
    await whileHeld(target, async (letGo) => {
      await newHere(page, await bare(page, 0.5, 0.6));
      if (text) await page.type(text);
      if (closed) await page.press('Escape');
      await letGo(true);
    });
    await noField(page, `a failed create of "${text}"`);
    expect(await onBoard(page), `a failed create of "${text}": the focus is not the board's`);
    await eventually(
      () => error(page),
      (now) => (text ? now === named(text) : now !== '' && !now.includes('wasn’t saved')),
      (now) => `a failed create of "${text}": "${now}"`,
    );
    await page.click('.toast-error button', 'Dismiss');
    await sleep(200);
    const [cards, notes] = [await page.count('.board-node'), await page.evaluate<number>(LIST_COUNT)];
    expect(
      cards === cardsBefore && notes === notesBefore && (!text || (await page.evaluate<boolean>(listLacks(text)))),
      `a failed create of "${text}" left ${cards} cards and ${notes} notes, not ${cardsBefore} and ${notesBefore}`,
    );
    await page.click(VIEWPORT).catch(() => {});
  }
  await takeBack(page, kept); // no step of the failed ones is in the way

  // A title that can't be saved keeps its field.
  const stubborn = 'F100 stubborn';
  await newCard(page, await bare(page, 0.5, 0.3));
  await whileHeld(target, async (letGo) => {
    await page.commit(stubborn);
    await page.press('Enter');
    await letGo(true);
  });
  await eventually(() => error(page), (now) => now.includes(WRITE_FAILED), (now) => `the failed title: "${now}"`);
  await sleep(300);
  expect((await fields(page)) === stubborn && (await inField(page)), `a title that failed to save: "${await fields(page)}"`);
  await page.press('Enter');
  await noField(page, 'Enter again');
  await page.click('.toast-error button', 'Dismiss');
  await cardIs(page, stubborn, 'the title tried again');
  await takeBack(page, stubborn);
}

async function leaving(target: Target): Promise<void> {
  const { page } = target;
  // An input method composing while the card comes.
  await whileHeld(target, async (letGo) => {
    await newHere(page, await bare(page, 0.5, 0.3));
    await page.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
    await letGo();
  });
  await eventually(() => page.count('.board-node[aria-label="にほ"]'), (n) => n === 1, () => 'the card while composing');
  await page.commit('日本');
  await cardIs(page, '日本', 'composed text');
  expect((await fields(page)) === '日本' && (await inField(page)), `composed: "${await fields(page)}"`);
  await page.press('Escape');
  await takeBack(page, '日本');

  // Staged as the page goes.
  const reloaded = 'F100 reloaded';
  await newCard(page, await bare(page, 0.5, 0.3));
  await whileHeld(target, async () => {
    await page.commit(reloaded);
    await reload(page);
  });
  await showWhiteboard(page);
  await cardIs(page, reloaded, 'a reload right after typing');

  // Its card taken off while the field is open.
  const removed = 'F100 removed';
  await newCard(page, await bare(page, 0.5, 0.7));
  await page.type(removed);
  await cardIs(page, removed, 'typed');
  await page.evaluate(`document.querySelector(${JSON.stringify(`${node(removed)} .node-remove`)}).click()`);
  await noCard(page, removed, 'taken off');
  await noField(page, 'its card taken off');
  expect(await onBoard(page), 'the focus after its card was taken off');
  await undo(page);
  await cardIs(page, removed, 'put back');
  await noField(page, 'the card back: no field');

  // Its note to the Trash while the field is open, the focus still in it.
  const trashed = 'F100 trashed';
  await newCard(page, await bare(page, 0.5, 0.5));
  await page.type(trashed);
  await cardIs(page, trashed, 'typed');
  await page.waitFor(`!!document.querySelector('[aria-label="Delete ${trashed}"]')`, 'the delete button in the list');
  await page.evaluate(`document.querySelector('[aria-label="Delete ${trashed}"]').click()`);
  await noCard(page, trashed, 'in the Trash');
  await noField(page, 'its note in the Trash');
  expect(await onBoard(page), 'the focus after its note went to the Trash');
  await undo(page);
  await cardIs(page, trashed, 'out of the Trash');
  await noField(page, 'the note back: no field');

  // To the Inspector, which saves first; then the view left while the write is held.
  const inspector = 'F100 inspector';
  await newCard(page, await bare(page, 0.85, 0.5));
  await page.type(inspector);
  await inspects(page, inspector, 'typed');
  await page.click('.inspected-name button');
  await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === ${JSON.stringify(inspector)}`, 'the title in the editor');
  await showWhiteboard(page);
  await noField(page, 'back on the board');

  const switched = 'F100 switched';
  await newCard(page, await bare(page, 0.85, 0.85));
  await page.type(switched);
  await page.evaluate(`[...document.querySelectorAll('.view-switch button')].find((b) => b.textContent === 'Editor').click()`);
  await page.waitFor(`!document.querySelector('.canvas-pane')`, 'the editor, with the field open');
  await page.waitFor(listHas(switched), 'the title saved when the board was left');
  await showWhiteboard(page);
  await cardIs(page, switched, 'back on the board');
  await noField(page, 'the board left and come back to');
}

async function places({ page, platform }: Target): Promise<void> {
  // At the edges of the view the field is still all on the screen.
  for (const [fx, fy] of [[0.99, 0.98], [0.01, 0.02]] as const) {
    await newCard(page, await spot(page, fx, fy));
    const [box, view] = [await rectOf(page, '.new-note'), await rectOf(page, VIEWPORT)];
    expect(box.x >= view.x && box.y >= view.y && box.x + box.w <= view.x + view.w && box.y + box.h <= view.y + view.h, `at ${fx}, ${fy} the field is off the screen: ${JSON.stringify({ box, view })}`);
    await page.press('Escape');
    await undoCard(page);
    await noField(page, 'at the edge');
  }

  // The Menu key: in the middle of the view. Zoomed out, the text is its normal size.
  const size = () => page.evaluate<number>(`document.querySelector('${FIELD}').getBoundingClientRect().height`);
  await page.clickAt(await bare(page, 0.5, 0.15));
  await page.press('ContextMenu');
  await page.waitFor(`!!document.activeElement?.closest('.block-menu')`, 'the menu of the Menu key');
  const before = await page.count('.board-node');
  await page.press('Enter');
  expect(await inField(page), 'no field after the Menu key');
  await eventually(() => page.count('.board-node'), (n) => n === before + 1, () => 'the card asked for by the Menu key did not come');
  const [box, middle] = [await rectOf(page, '.new-note'), await spot(page, 0.5, 0.5)];
  expect(Math.abs(box.x + box.w / 2 - middle.x) <= 2 && Math.abs(box.y + box.h / 2 - middle.y) <= 2, `the Menu key: not in the middle: ${JSON.stringify({ box, middle })}`);
  const normal = await size();
  await page.press('Escape');
  await undoCard(page);
  for (let i = 0; i < 3; i++) await page.click('[aria-label="Zoom out"]');
  const titled = 'F100 small';
  await newCard(page, await bare(page, 0.5, 0.5));
  expect((await size()) === normal, `zoomed out, the field is ${await size()} px high, not ${normal}`);
  await page.type(titled);
  await cardIs(page, titled, 'zoomed out');
  const [field, card] = [await rectOf(page, '.new-note'), await rectOf(page, node(titled))];
  expect(Math.abs(field.x - card.x) <= 2 && Math.abs(field.y - card.y) <= 2, `zoomed out, the field is not on the card: ${JSON.stringify({ field, card })}`);
  await page.press('Escape');
  await page.click('.zoom-level');
  await takeBack(page, titled);

  // Not offered while the cards are loading.
  await showEditor(page);
  await holdBoard(page, platform);
  try {
    await showWhiteboard(page);
    expect(!(await page.count('.board-node')), 'the cards were not held back');
    await page.clickAt(await spot(page, 0.5, 0.5), { button: 'right' });
    await sleep(300);
    expect((await page.count('.block-menu')) === 0, 'a menu of the board before its cards are there');
  } finally {
    await page.evaluate('window.e2eRelease()');
  }
  await page.waitFor(`!!document.querySelector('.board-node')`, 'the cards');
}

/** Over a painted card, the field is the field: a press in it doesn't take the card. */
async function painted({ page }: Target): Promise<void> {
  await bring(page, ONE.at);
  await zoomTo(page, 0.2, ONE.at);
  await page.waitFor(PAINTED, 'a painted board');
  await sleep(300);
  const card = await middleOf(page, ONE.at);
  const here = { x: card.x - 60, y: card.y };
  await newHere(page, here);
  await page.type('F100 painted');
  await inspects(page, 'F100 painted', 'on the painted board');
  const box = await rectOf(page, '.new-note');
  expect(card.x > box.x && card.x < box.x + box.w - 4 && card.y > box.y && card.y < box.y + box.h, `the field is not over the painted card: ${JSON.stringify({ box, card })}`);
  // On the field, over the middle of the painted card.
  const from = { x: card.x + 4, y: card.y };
  const onTop = await page.evaluate<boolean>(`!!document.elementFromPoint(${from.x}, ${from.y})?.closest('.new-note')`);
  expect(onTop, 'a press on the field would land on something else');
  const top = () => page.evaluate<string>(`document.querySelector(${JSON.stringify(node(ONE.name))})?.style.top ?? 'not there'`);
  await page.mouse('mouseMoved', from, { button: 'none' });
  await eventually(top, (now) => now === `${ONE.at.y}px`, (now) => `the card under the field: ${now}`);
  await page.mouse('mousePressed', from, { buttons: 1 });
  await page.mouse('mouseMoved', { x: from.x, y: from.y + 60 }, { buttons: 1 });
  await release(page, { x: from.x, y: from.y + 60 });
  await sleep(SAVE_MS);
  await page.mouse('mouseMoved', from, { button: 'none' });
  await sleep(200);
  expect((await inField(page)) && (await top()) === `${ONE.at.y}px`, `a press in the field took the painted card under it: ${await top()}`);
  await page.press('Escape');
  await noField(page, 'painted');
  await hoverSays(page, here, 'F100 painted', 'the new card on the painted board');
  const id = await page.evaluate<string | null>(`document.elementFromPoint(${here.x}, ${here.y})?.closest('.board-node')?.dataset.boardId ?? null`);
  if (id) made.add(id);
  await undo(page);
  await hoverSays(page, here, null, 'the new card undone on the painted board');
}

export const boardNewNoteFlows: Flow[] = [
  {
    id: 'F100',
    name: 'whiteboard: “New note here” makes a note and its card in one write and one undo step, its title typed on the card at once, and nothing typed is lost',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page, platform } = target;
      await showWhiteboard(page);
      made.clear();
      const parts = [typing, closing, selections, failures, leaving, places];
      for (const [i, part] of parts.entries()) {
        await bring(page, { x: HERE.x, y: HERE.y + i * 1500 }); // bare: what the parts before made is elsewhere
        const started = Date.now();
        await part(target).catch((failure: unknown) => {
          throw new Error(`${part.name}: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
        });
        console.log(`      F100 ${part.name}: ${Date.now() - started} ms`);
      }
      await onLargeBoard(target, () => painted(target));
      const viewId = await page.evaluate<string>(VIEW_ID[platform]);
      await showEditor(page);
      await writeRows(page, { entities: [...made].map((id) => ({ id })), roles: [], placements: [...made].map((entityId) => ({ viewId, entityId })) }, true);
      await reload(page);
    },
  },
];
