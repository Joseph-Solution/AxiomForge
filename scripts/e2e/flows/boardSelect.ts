// Several cards selected together on the whiteboard, by clicks (F95) and by a box or Ctrl+A (F96;
// docs/architecture/canvas.md#selecting-several).

import { VIEW_ID, boardRows } from '../boardRows';
import { CTRL, SHIFT, sleep, type Page } from '../cdp';
import { ONE, PAINTED, TWO, bring, middleOf, onLargeBoard, paintedAt } from './farBoard';
import { WAYS } from './dragCancel';
import { BOTH, FOLDER_ROW, MENU_CLOSED, clickUndo, eventually, expect, holdOf, holdRead, reload, rightClickAt, rowCenter, SAVE_MS, showEditor, showWhiteboard, writeRows, type Flow } from './helpers';
import type { Target } from '../targets';

/** Far from what other flows put on the board. */
export const ORIGIN = { x: -6000, y: -6000 };
export const at = (x: number, y: number) => ({ x: ORIGIN.x + x, y: ORIGIN.y + y });
export const [A, B, C, HUB, LINK] = ['F95 A', 'F95 B', 'F95 C', 'F95 Hub', 'F95 Link'];
/** The ids of the two relations, which is how the Inspector's details name them. */
export const [HUB_ID, LINK_ID] = ['e2e-f95-hub', 'e2e-f95-link'];
/** A hub of the three notes, with no place of its own, comes up between them; a link from A to C, its label below it. */
const PLACES = [at(-230, -120), at(30, -120), at(-100, 80)];

export const node = (name: string) => `.board-node[aria-label="${name}"]`;
const EDITOR = '.inspector-editor .ProseMirror';

/** What the board outlines, what it says is in the group, and what the Inspector shows. */
export const seen = (page: Page) =>
  page.evaluate<{ outlined: string; pressed: string; count: string; inspector: string; shows: string }>(`(() => {
    const names = (selector) => [...document.querySelectorAll(selector)].map((n) => n.getAttribute('aria-label')).sort().join(', ');
    const pane = document.querySelector('.inspector-pane');
    return {
      outlined: names('.board-node.active'),
      pressed: names('.board-node[aria-pressed="true"]') + (document.querySelector('.board-node[aria-pressed="false"]') ? ' …' : ''),
      count: pane.querySelector('[role="status"]').textContent,
      inspector: [...pane.children].filter((e) => getComputedStyle(e).display !== 'none' && e.textContent).map((e) => e.textContent).join('|'),
      // A note by its name, a relation by its id.
      shows: (pane.querySelector('.inspected-name') ?? pane.querySelector('.inspector-details code'))?.textContent.replace(' ↗', '') ?? '',
    };
  })()`);

export async function grouped(page: Page, names: string[], what: string): Promise<void> {
  const list = [...names].sort().join(', ');
  const count = `${names.length} selected`;
  await eventually(
    () => seen(page),
    (s) => s.outlined === list && s.pressed === list && s.count === count && s.inspector === `Inspector|${count}`,
    (s) => `${what}: not a group of ${list}: ${JSON.stringify(s)}`,
  );
}

/** No group: only the selection is outlined, and the Inspector shows what is selected. */
export async function plain(page: Page, selected: string, what: string, outlined = selected): Promise<void> {
  await eventually(
    () => seen(page),
    (s) => s.outlined === outlined && s.pressed === '' && s.count === '' && s.shows === selected && s.inspector.includes('Details'),
    (s) => `${what}: not plainly "${selected}": ${JSON.stringify(s)}`,
  );
}

/** Clicks the middle of a card, which must be what is there: on a narrow window a panned card can be under the list. */
export async function click(page: Page, name: string, modifiers = 0): Promise<void> {
  const spot = await page.center(node(name));
  const hit = await page.evaluate<string | null>(`document.elementFromPoint(${spot.x}, ${spot.y})?.closest('.board-node')?.getAttribute('aria-label') ?? null`);
  expect(hit === name, `a click for ${name} would land on ${hit ?? 'something else'}`);
  await page.clickAt(spot, { modifiers });
}
/** The card's ×, which takes off that card alone, in a group or not. */
const takeOff = (page: Page, name: string) => page.evaluate(`document.querySelector(${JSON.stringify(`${node(name)} .node-remove`)}).click()`);
export const focus = (page: Page, name: string) => page.evaluate(`document.querySelector(${JSON.stringify(node(name))}).focus()`);
export const placeOf = (page: Page, name: string) => page.evaluate<string>(`(({ style }) => style.left + ' ' + style.top)(document.querySelector(${JSON.stringify(node(name))}))`);
/** A spot of the board with nothing on it, below the cards brought to the middle. */
export const bare = async (page: Page) => {
  const middle = await page.center('.canvas-viewport');
  return { x: middle.x, y: middle.y + 220 };
};

/** Selects `name` in the ordinary way, and waits for it. */
export async function select(page: Page, name: string, shows = name): Promise<void> {
  await click(page, name);
  await sleep(150); // one selected already looks it before the click has done its work
  await plain(page, shows, `a click on ${name}`, name);
}

/** A group of A, which is selected, and B. */
export async function makeGroup(page: Page): Promise<void> {
  await select(page, A);
  await click(page, B, CTRL);
  await grouped(page, [A, B], 'Ctrl+click on a second card');
}

/** `more`: cards of the flow's own, with this text, and with `loop` a link from the card to itself. */
export async function withOwnCards({ page, platform }: Target, check: () => Promise<void>, more: { id: string; title: string; at?: { x: number; y: number }; text?: string; loop?: boolean }[] = []): Promise<void> {
  const viewId = await page.evaluate<string>(VIEW_ID[platform]);
  const { entities: [like], placements: [place] } = boardRows(viewId, 1);
  const now = Date.now();
  const made = (id: string, title: string, extra: object = {}) => ({ ...like, id, title, plainText: '', createdAt: now, updatedAt: now, ...extra });
  const relation = (id: string, title: string) => made(id, title, { kind: 'relation', linkOrigin: 'explicit' });
  const roles = (relationId: string, ids: number[], names: string[]) =>
    ids.map((n, slot) => ({ id: `${relationId}-${slot}`, relationId, targetId: `e2e-f95-${n}`, targetBlockId: null, roleName: names[slot], sortOrder: slot }));
  const rows = {
    entities: [...[A, B, C].map((name, n) => made(`e2e-f95-${n}`, name)), relation(HUB_ID, HUB), relation(LINK_ID, LINK)],
    placements: PLACES.map((spot, n) => ({ ...place, entityId: `e2e-f95-${n}`, ...spot })),
    roles: [...roles(HUB_ID, [0, 1, 2], ['one', 'two', 'three']), ...roles(LINK_ID, [0, 2], ['source', 'target'])],
  };
  for (const { id, title, at: spot, text = '', loop } of more) {
    rows.entities.push(made(id, title, { plainText: text }));
    if (spot) rows.placements.push({ ...place, entityId: id, ...spot });
    if (!loop) continue;
    rows.entities.push(relation(`${id}-loop`, ''));
    rows.roles.push(...['source', 'target'].map((roleName, slot) => ({ id: `${id}-loop-${slot}`, relationId: `${id}-loop`, targetId: id, targetBlockId: null, roleName, sortOrder: slot })));
  }
  await showEditor(page);
  await writeRows(page, rows);
  try {
    await reload(page);
    await showWhiteboard(page);
    // About 70%, so that all of it is in view on the narrowest window: there the board is under 400 px wide.
    await page.click('.zoom-level');
    for (let i = 0; i < 2; i++) await page.click('.zoom-controls button[aria-label="Zoom out"]');
    await bring(page, ORIGIN);
    await check();
  } finally {
    // At 100% again, for the flows after this one: the zoom is kept.
    await showWhiteboard(page);
    await page.click('.zoom-level');
    await sleep(SAVE_MS);
    await showEditor(page);
    // A hub that a flow has pinned has a placement by now: left behind, it would be placed for the next flow.
    await writeRows(page, { ...rows, placements: rows.entities.map(({ id }) => ({ viewId, entityId: id })) }, true);
    await reload(page);
  }
}

async function onItsOwnCards({ page, platform }: Target): Promise<void> {
  // Adding and taking out. The selection of the list and the editor stays where it was.
  await makeGroup(page);
  expect((await page.text('.item-row.selected .entity-name')) === A, 'the group changed what the list has selected');
  // Shift+click selects no text of the page, even with a caret to stretch a selection from.
  await page.evaluate(`getSelection().collapse(document.querySelector('.canvas-hint').firstChild, 0)`);
  await click(page, C, SHIFT);
  await grouped(page, [A, B, C], 'Shift+click');
  expect((await page.evaluate<string>('getSelection().toString()')) === '', 'Shift+click selected text');
  await click(page, C, CTRL);
  await grouped(page, [A, B], 'Ctrl+click on a card of the group');
  await click(page, HUB, CTRL);
  await grouped(page, [A, B, HUB], 'Ctrl+click on an automatic hub');
  await click(page, HUB, SHIFT);
  await grouped(page, [A, B], 'Shift+click takes the hub out');
  // Two quick toggles are not an opening.
  const middle = await page.center(node(C));
  await page.clickAt(middle, { modifiers: CTRL });
  await page.clickAt(middle, { modifiers: CTRL, clickCount: 2 });
  await sleep(300);
  await grouped(page, [A, B], 'a Ctrl+double-click');

  // Back to one, which is selected in the ordinary way; here it is not the one selected before.
  await click(page, A, CTRL);
  await plain(page, B, 'one card left');
  // With no card selected, the first card clicked so is just selected.
  await page.click('.edge-label button', LINK);
  await plain(page, LINK_ID, 'a click on the link', '');
  await click(page, B, CTRL);
  await plain(page, B, 'Ctrl+click with no card selected');

  // With a card asked for and not read yet: a Ctrl+click that only makes a group asks for nothing and leaves
  // that one coming, which then ends the group. Back to one card is an ordinary selection, and the later one wins.
  for (const backToOne of [false, true]) {
    if (backToOne) await makeGroup(page);
    else await select(page, A);
    await sleep(SAVE_MS);
    const read = await holdRead(page, platform);
    // A plain click on a card ends the group at once, so with a group it is the link that is asked for.
    if (backToOne) await page.click('.edge-label button', LINK);
    else await click(page, C);
    await page.waitFor('window.e2eReadHeld', 'the read of what was clicked');
    await click(page, B, CTRL);
    if (backToOne) await eventually(() => seen(page), (s) => s.count === '' && s.shows === A, (s) => `back to one while a card is asked for: ${JSON.stringify(s)}`);
    else await grouped(page, [A, B], 'Ctrl+click while a card is asked for');
    await read();
    await sleep(300);
    await plain(page, backToOne ? A : C, backToOne ? 'the card left of the group, asked for last' : 'the card asked for before the Ctrl+click');
  }

  // What ends the group.
  const ways: [string, () => Promise<unknown>, string, string?][] = [
    ['a click on a card', () => click(page, C), C],
    ['a click on the row selected already', async () => page.clickAt(await rowCenter(page, A)), A],
    ['a click on a link', () => page.click('.edge-label button', LINK), LINK_ID, ''],
    ['a click on the empty board', async () => page.clickAt(await bare(page)), A],
    ['Escape', () => page.press('Escape'), A],
    ['a switch of the view', async () => (await showEditor(page), showWhiteboard(page)), A],
  ];
  for (const [what, end, selected, outlined] of ways) {
    await makeGroup(page);
    await end();
    await plain(page, selected, what, outlined);
  }
  await makeGroup(page);
  await page.click('button', '+ Note');
  await page.waitFor(`!!document.querySelector('.editor-pane .title-input')`, 'the new note');
  await showWhiteboard(page);
  await eventually(() => seen(page), (s) => s.outlined === '' && s.count === '' && s.pressed === '', (s) => `+ Note: ${JSON.stringify(s)}`);

  // What doesn't: a pan, keys typed in a field, a right-click and its menu.
  await makeGroup(page);
  const from = await bare(page);
  for (const [a, b] of [[from, { x: from.x + 40, y: from.y }], [{ x: from.x + 40, y: from.y }, from]]) {
    await page.pointerDrag(a, b);
  }
  await grouped(page, [A, B], 'a pan');
  await page.evaluate(`document.querySelector('.list-pane input').focus()`);
  await page.press('Escape');
  await page.press(' ');
  await sleep(200);
  await grouped(page, [A, B], 'Escape and Space in a field');
  await rightClickAt(page, await page.center(node(C)));
  await grouped(page, [A, B], 'a right-click');
  await page.press('Escape');
  await page.waitFor(MENU_CLOSED, 'the menu closed');
  await grouped(page, [A, B], 'Escape in the menu');

  // A plain drag of a card outside the group moves only that card, and the group stays. Ctrl+Z after it undoes it as ever.
  const places = () => Promise.all([A, B, C].map((name) => placeOf(page, name)));
  const [was, wasB] = [await places(), await placeOf(page, B)];
  const grip = (await holdOf(page, C)).grip;
  await page.pointerDrag(grip, { x: grip.x + 20, y: grip.y - 30 });
  await eventually(() => placeOf(page, C), (p) => p !== was[2], () => 'a card outside the group was not dragged');
  expect((await places()).slice(0, 2).join() === was.slice(0, 2).join(), 'a drag of a card outside the group moved the group');
  await grouped(page, [A, B], 'a drag');
  await sleep(SAVE_MS);
  await page.press('z', CTRL);
  await eventually(() => placeOf(page, C), (p) => p === was[2], (p) => `Ctrl+Z left the card at ${p}, not ${was[2]}`);
  await grouped(page, [A, B], 'Ctrl+Z');
  // Ctrl+Z while the press is held calls it off: nothing is taken out.
  const onB = (await holdOf(page, B)).grip;
  await page.mouse('mouseMoved', onB, { button: 'none', modifiers: CTRL });
  await page.mouse('mousePressed', onB, { modifiers: CTRL, buttons: 1 });
  await page.press('z', CTRL);
  await page.mouse('mouseReleased', onB, { modifiers: CTRL, buttons: 0 });
  await sleep(200);
  await grouped(page, [A, B], 'Ctrl+Z during a Ctrl+press');
  // A hand that shakes by 2 px drags nothing: it is a click.
  await page.mouse('mousePressed', onB, { modifiers: CTRL, buttons: 1 });
  await page.mouse('mouseMoved', { x: onB.x + 2, y: onB.y }, { modifiers: CTRL, buttons: 1 });
  await page.mouse('mouseReleased', { x: onB.x + 2, y: onB.y }, { modifiers: CTRL, buttons: 0 });
  await plain(page, A, 'a shaking Ctrl+click');
  expect((await placeOf(page, B)) === wasB, 'a shaking Ctrl+click moved the card');

  // The keyboard: Space is Ctrl+click, a held one only once; Enter is as ever.
  await focus(page, B);
  await page.press(' ');
  await grouped(page, [A, B], 'Space');
  await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, autoRepeat: true });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await sleep(200);
  await grouped(page, [A, B], 'Space held down');
  await page.press(' ');
  await plain(page, A, 'Space again');
  await page.press('Enter');
  await plain(page, B, 'Enter');

  // A card removed drops out of the group, and Undo brings it back into it.
  await makeGroup(page);
  await click(page, C, CTRL);
  await takeOff(page, C);
  await grouped(page, [A, B], '× on a card of the group');
  await clickUndo(page);
  await grouped(page, [A, B, C], 'Undo');
  await page.press('Escape');
  // The same with the selected card, which leaves no group: Undo brings it back, "+ Add" does not.
  await makeGroup(page);
  const wasAt = await placeOf(page, A);
  const takeOffA = async () => {
    await takeOff(page, A);
    await plain(page, A, 'the selected card of a group of two taken off', '');
  };
  await takeOffA();
  await clickUndo(page);
  await grouped(page, [A, B], 'Undo of the card that ended the group');
  await takeOffA();
  await page.click('.canvas-add');
  await plain(page, A, '+ Add after the card that ended the group');
  // Back where it was, for what follows.
  for (const where of [undefined, wasAt]) {
    await sleep(SAVE_MS);
    await page.press('z', CTRL);
    await eventually(() => page.evaluate<boolean>(`!!document.querySelector('${node(A)}')`), (there) => there === !!where, () => `Ctrl+Z ${where ? 'did not bring the card back' : 'did not undo + Add'}`);
  }
  expect((await placeOf(page, A)) === wasAt, 'the card is not back where it was');

  // What is being typed in the Inspector is hidden, not taken away, and saved.
  await select(page, HUB, HUB_ID);
  await page.waitFor(`!!document.querySelector('${EDITOR}')`, 'the editor of the relation');
  await page.click(EDITOR);
  await page.evaluate(`document.querySelector('${EDITOR}').dataset.f95 = 'kept'`);
  await page.type('typed, then grouped');
  await click(page, B, CTRL);
  await grouped(page, [HUB, B], 'Ctrl+click while typing in the Inspector');
  // A card clicked shows no focus ring, which would look like one more outline.
  expect(await page.evaluate<boolean>(`document.activeElement.matches('.board-node:not(:focus-visible)')`), 'the Ctrl+click left a focus ring');
  await sleep(SAVE_MS);
  await page.press('Escape');
  await plain(page, HUB_ID, 'Escape after typing', HUB);
  expect((await page.text(`${EDITOR}[data-f95="kept"]`)).includes('typed, then grouped'), 'the editor of the Inspector was not kept');
  await reload(page);
  await showWhiteboard(page);
  await select(page, HUB, HUB_ID);
  await eventually(() => page.evaluate<string>(`document.querySelector('${EDITOR}')?.textContent ?? ''`), (t) => t.includes('typed, then grouped'), (t) => `what was typed is stored as "${t}"`);
}

/** On a painted board the group is painted, and adds no element however many cards are in it. */
async function onPaintedBoard(page: Page): Promise<void> {
  await page.click('.zoom-controls button', 'Fit');
  await page.waitFor(PAINTED, 'a painted board');
  const spot = (card: { at: { x: number; y: number } }) => middleOf(page, card.at);
  /** A card of the grid (farBoard.ts puts them from {0, 9000}, 16 in a row). */
  const inGrid = (n: number) => spot({ at: { x: (n % 16) * 260, y: 9000 + Math.floor(n / 16) * 150 } });
  const edge = () => middleOf(page, { x: TWO.at.x - 100, y: TWO.at.y });
  /** With nothing pointed at or focused, what is an element over the painting. */
  const elements = async () => {
    await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
    await page.evaluate('document.activeElement.blur()');
    await sleep(200);
    return page.count('.canvas-viewport *');
  };
  const count = (n: number) => eventually(() => seen(page), (s) => s.count === `${n} selected`, (s) => `on a painted board: ${JSON.stringify(s)}, not ${n}`);

  await page.clickAt(await spot(ONE));
  await eventually(() => seen(page), (s) => s.inspector.includes(ONE.name), (s) => `a painted card is not selected: ${JSON.stringify(s)}`);
  const before = await elements();
  const colour = await paintedAt(page, await edge());
  /** The left side of a card of the grid, where its outline is. */
  const sideOf = async (n: number) => {
    const at = { x: (n % 16) * 260 - 100, y: 9000 + Math.floor(n / 16) * 150 };
    return paintedAt(page, await middleOf(page, at));
  };
  const [member, outsider] = [await sideOf(40), await sideOf(100)];
  await page.clickAt(await spot(TWO), { modifiers: CTRL });
  await count(2);
  // A press with no move before it, as a finger's: the element is made first.
  const first = await inGrid(0);
  await page.mouse('mousePressed', first, { modifiers: SHIFT, buttons: 1 });
  await page.mouse('mouseReleased', first, { modifiers: SHIFT, buttons: 0 });
  await count(3);
  await page.clickAt(await inGrid(40), { modifiers: CTRL });
  await count(4);
  await page.clickAt(await inGrid(200), { modifiers: CTRL });
  await count(5);
  const after = await elements();
  expect(after === before, `a group of 5 on a painted board: ${after} elements, not ${before}`);
  expect((await paintedAt(page, await edge())) !== colour, 'a card of the group is not outlined in the painting');
  expect((await sideOf(40)) !== member, 'another card of the group is not outlined in the painting');
  expect((await sideOf(100)) === outsider, 'a card outside the group is outlined in the painting');
  await page.press('Escape');
  await eventually(async () => paintedAt(page, await edge()), (now) => now === colour, (now) => `the outline is left painted: ${now}, not ${colour}`);
}

// ------------------------------------------------------------ F96: the switch, a box, Ctrl+A

/** A place of the board, from ORIGIN, on the page. */
export const spot = (page: Page, [x, y]: [number, number]) => middleOf(page, { x: ORIGIN.x + x - 100, y: ORIGIN.y + y - 38 });
/** A card of its own far out of view, and a note that is on no board, with a title too long for a narrow toolbar. */
const FAR = 'F96 Far';
const LONG = 'F96 a title far too long for the toolbar of a narrow board';
export const tool = (name: string) => `.tool-switch button[aria-label="${name}"]`;
const onTool = (page: Page) => page.evaluate<string>(`[...document.querySelectorAll('.tool-switch button[aria-pressed="true"]')].map((b) => b.getAttribute('aria-label')).join()`);
const viewOf = (page: Page) => page.evaluate<string>(`document.querySelector('.canvas-world').style.transform`);
export const boxOf = (page: Page) =>
  page.evaluate<{ x: number; y: number } | null>(`(() => { const r = document.querySelector('.select-box')?.getBoundingClientRect(); return r ? { x: r.left, y: r.top } : null; })()`);
const cursor = (page: Page) => page.evaluate<string>(`getComputedStyle(document.querySelector('.canvas-viewport')).cursor`);
const outlines = (page: Page, names: string[], what: string) =>
  eventually(() => seen(page), (s) => s.outlined === [...names].sort().join(', '), (s) => `${what}: outlined "${s.outlined}", not ${names.join(', ')}`);

/** A spot of the page, which must be the empty board: a press elsewhere would check nothing. */
export async function bareAt(page: Page, at: { x: number; y: number }): Promise<{ x: number; y: number }> {
  const hit = await page.evaluate<string>(`((e) => e?.closest('.canvas-viewport') && !e.closest('[data-board-id]') ? '' : (e?.outerHTML.slice(0, 80) ?? 'nothing'))(document.elementFromPoint(${at.x}, ${at.y}))`);
  expect(hit === '', `a press at ${Math.round(at.x)},${Math.round(at.y)} would land on ${hit}, not on the empty board`);
  return at;
}

/** Presses on the empty board at `from` and moves to `to`, the button still down. The keys are held for the press only. */
export async function drawBox(page: Page, from: [number, number], to: [number, number], modifiers = 0): Promise<{ x: number; y: number }> {
  const [a, b] = [await bareAt(page, await spot(page, from)), await spot(page, to)];
  await page.mouse('mouseMoved', a, { button: 'none' });
  await page.mouse('mousePressed', a, { modifiers, buttons: 1 });
  await page.mouse('mouseMoved', { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, { buttons: 1 });
  await page.mouse('mouseMoved', b, { buttons: 1 });
  return b;
}
export const release = (page: Page, at: { x: number; y: number }) => page.mouse('mouseReleased', at, { buttons: 0 });
export async function box(page: Page, from: [number, number], to: [number, number], modifiers = 0): Promise<void> {
  await release(page, await drawBox(page, from, to, modifiers));
}

/** Corners of boxes: what each touches, pressed at its first corner. */
const TOP_LEFT: [number, number] = [-260, -170];
const AB: [[number, number], [number, number]] = [TOP_LEFT, [250, -100]];
const ONLY_A: [[number, number], [number, number]] = [TOP_LEFT, [-200, -100]];
const ONLY_B: [[number, number], [number, number]] = [[260, -170], [200, -100]];
const ONLY_C: [[number, number], [number, number]] = [[-260, 190], [-60, 130]];
const NONE: [[number, number], [number, number]] = [[-260, 190], [250, 220]];
/** The automatic hub between the three is in it too, and is not taken. */
const ALL: [[number, number], [number, number]] = [TOP_LEFT, [250, 140]];

async function boxes({ page }: Target): Promise<void> {
  // The app starts with "Move view": a drag on the empty board moves the view, and draws nothing.
  expect((await onTool(page)) === 'Move view', `the app starts with "${await onTool(page)}"`);
  expect((await cursor(page)) === 'grab', `the pointer in Move view is ${await cursor(page)}`);
  await select(page, A);
  const home = await viewOf(page);
  const end = await drawBox(page, ...AB);
  expect((await boxOf(page)) === null, 'Move view drew a box');
  expect((await viewOf(page)) !== home, 'Move view did not move the view');
  await release(page, end);
  await bring(page, ORIGIN);

  await page.click(tool('Select'));
  expect((await onTool(page)) === 'Select', 'the switch does not say Select');
  expect((await cursor(page)) === 'crosshair', `the pointer in Select is ${await cursor(page)}`);

  // Two or more: the group. Until the release only the outlines say so.
  const view = await viewOf(page);
  const at = await drawBox(page, ...ALL);
  await outlines(page, [A, B, C], 'while the box is drawn');
  const during = await seen(page);
  expect(during.pressed === '' && during.count === '' && during.shows === A, `before the release: ${JSON.stringify(during)}`);
  expect((await boxOf(page)) !== null, 'no box is drawn');
  expect((await viewOf(page)) === view, 'a box moved the view');
  await release(page, at);
  await grouped(page, [A, B, C], 'a box over the three');
  expect((await boxOf(page)) === null, 'the box is left after the release');
  expect((await page.evaluate<string>('getSelection().toString()')) === '', 'drawing a box selected text');
  // One: selected in the ordinary way. None: the group ends, and the selection stays.
  await box(page, ...ONLY_B);
  await plain(page, B, 'a box over one card');
  await box(page, ...AB);
  await grouped(page, [A, B], 'a box over two');
  await box(page, ...NONE);
  await plain(page, B, 'a box over nothing');
  // Released outside the window.
  const out = await drawBox(page, ...AB);
  const outside = { x: (await page.evaluate<number>('innerWidth')) + 100, y: out.y };
  await page.mouse('mouseMoved', outside, { buttons: 1 });
  await release(page, outside);
  await grouped(page, [A, B], 'a release outside the window');

  // With Shift or Ctrl held at the press they are added; then none changes nothing.
  await select(page, A);
  await box(page, ...ONLY_B, SHIFT);
  await grouped(page, [A, B], 'Shift and a box, to the selected card');
  const added = await drawBox(page, ...ONLY_C, CTRL);
  await outlines(page, [A, B, C], 'while Ctrl and a box are drawn');
  await release(page, added);
  await grouped(page, [A, B, C], 'Ctrl and a box, to the group');
  await box(page, ...NONE, SHIFT);
  await grouped(page, [A, B, C], 'Shift and a box over nothing');
  // A press that moves less than 4 px is a click.
  const click = await bareAt(page, await spot(page, TOP_LEFT));
  await page.mouse('mousePressed', click, { buttons: 1 });
  await page.mouse('mouseMoved', { x: click.x + 2, y: click.y + 2 }, { buttons: 1 });
  await release(page, { x: click.x + 2, y: click.y + 2 });
  await plain(page, A, 'a shaking click on the empty board');

  // A drag on a card still moves that card, and the middle button still moves the view.
  const wasB = await placeOf(page, B);
  const grip = (await holdOf(page, B)).grip;
  await page.pointerDrag(grip, { x: grip.x + 20, y: grip.y - 30 });
  await eventually(() => placeOf(page, B), (p) => p !== wasB, () => 'a drag on a card in Select did not move it');
  await sleep(SAVE_MS);
  await page.press('z', CTRL);
  await eventually(() => placeOf(page, B), (p) => p === wasB, () => 'Ctrl+Z after the drag');
  const middle = await bareAt(page, await spot(page, TOP_LEFT));
  await page.mouse('mousePressed', middle, { button: 'middle', buttons: 4 });
  await page.mouse('mouseMoved', { x: middle.x + 40, y: middle.y }, { button: 'middle', buttons: 4 });
  expect((await viewOf(page)) !== view && (await boxOf(page)) === null, 'the middle button did not move the view');
  await page.mouse('mouseMoved', middle, { button: 'middle', buttons: 4 });
  await page.mouse('mouseReleased', middle, { button: 'middle', buttons: 0 });
  // A change of the switch changes nothing in the group.
  await box(page, ...AB);
  await page.click(tool('Move view'));
  await grouped(page, [A, B], 'the switch to Move view');
  await page.click(tool('Select'));
  await grouped(page, [A, B], 'the switch to Select');
}

async function calledOff({ page }: Target): Promise<void> {
  // Every way a drag of a card is called off. Before it, a move is made, which an undo key must leave alone.
  const grip = (await holdOf(page, B)).grip;
  await page.pointerDrag(grip, { x: grip.x, y: grip.y - 12 });
  await sleep(SAVE_MS);
  const moved = await placeOf(page, B);
  const ways: typeof WAYS = { ...WAYS, 'Ctrl+Y': (p) => p.press('y', CTRL) };
  for (const [how, way] of Object.entries(ways)) {
    await box(page, ...AB);
    await grouped(page, [A, B], `before ${how}`);
    const at = await drawBox(page, ...ONLY_C);
    await outlines(page, [C], `before ${how}`);
    await way(page, at, '.canvas-viewport');
    await eventually(() => boxOf(page), (b) => b === null, () => `${how}: the box is not called off`);
    await grouped(page, [A, B], how);
    await page.mouse('mouseMoved', { x: at.x + 30, y: at.y }, { buttons: how === 'a release that never came' ? 0 : 1 });
    expect((await boxOf(page)) === null, `${how}: the box came back`);
    await release(page, at);
    await grouped(page, [A, B], `the release after ${how}`);
    expect((await page.evaluate<boolean>(MENU_CLOSED)) && (await placeOf(page, B)) === moved, `${how}: the key or button did something else too`);
  }
  // A finger draws a box too, and its cancel calls it off.
  const touch = (type: string, at?: { x: number; y: number }) => page.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
  const swipe = async ([from, to]: typeof AB) => {
    await touch('touchStart', await bareAt(page, await spot(page, from)));
    await touch('touchMove', await spot(page, to));
  };
  await swipe(ALL);
  await touch('touchEnd');
  await grouped(page, [A, B, C], 'a box by touch');
  await swipe(ONLY_A);
  await outlines(page, [A], 'a box by touch');
  await touch('touchCancel');
  await grouped(page, [A, B, C], 'a cancelled touch');

  // A second pointer on the empty board does nothing while a box is drawn.
  await box(page, ...AB);
  const at = await drawBox(page, ...ONLY_C);
  await touch('touchStart', await bareAt(page, await spot(page, TOP_LEFT)));
  await touch('touchMove', await spot(page, [250, -100]));
  await touch('touchEnd');
  await outlines(page, [C], 'a second pointer while a box is drawn');
  await release(page, at);
  await plain(page, C, 'the release of the box after a second pointer');
  await sleep(SAVE_MS);
  await page.press('z', CTRL);

  // Nor while the view is moved, where it once took the drag over and ended the group.
  await box(page, ...AB);
  await page.click(tool('Move view'));
  const from = await bareAt(page, await spot(page, TOP_LEFT));
  await page.mouse('mousePressed', from, { buttons: 1 });
  await page.mouse('mouseMoved', { x: from.x + 20, y: from.y }, { buttons: 1 });
  await touch('touchStart', await bareAt(page, await spot(page, [-260, 190])));
  await touch('touchEnd');
  await grouped(page, [A, B], 'a second pointer while the view is moved');
  const after = await viewOf(page);
  await page.mouse('mouseMoved', { x: from.x + 40, y: from.y }, { buttons: 1 });
  expect((await viewOf(page)) !== after, 'a second pointer took the drag of the view over');
  // A lost pointer ends it: the view stays where it is.
  await page.evaluate(`document.querySelector('.canvas-viewport').releasePointerCapture(1)`);
  await page.mouse('mouseMoved', { x: from.x + 50, y: from.y }, { buttons: 1 });
  const lost = await viewOf(page);
  await page.mouse('mouseMoved', { x: from.x + 90, y: from.y }, { buttons: 1 });
  expect((await viewOf(page)) === lost, 'a lost pointer did not end the drag of the view');
  await release(page, from);
  await bring(page, ORIGIN);
  await page.click(tool('Select'));
}

async function whileDrawn({ page }: Target): Promise<void> {
  // A scroll or a zoom leaves the first corner on the same place of the board, and takes in more of it.
  await select(page, A);
  const at = await drawBox(page, ...AB);
  await outlines(page, [A, B], 'before the scroll');
  const cornerOn = async (what: string) => {
    await eventually(
      async () => ({ box: await boxOf(page), want: await spot(page, TOP_LEFT) }),
      ({ box, want }) => !!box && Math.hypot(box.x - want.x, box.y - want.y) < 3,
      (seen) => `${what}: the first corner left its place: ${JSON.stringify(seen)}`,
    );
  };
  await page.wheel(at, 200);
  await outlines(page, [A, B, C], 'after the scroll');
  await cornerOn('a scroll');
  await page.wheel(at, 60, CTRL);
  await cornerOn('a zoom');
  await release(page, at);
  await grouped(page, [A, B, C], 'the release after a scroll and a zoom');
  await page.click('.zoom-level');
  for (let i = 0; i < 2; i++) await page.click('.zoom-controls button[aria-label="Zoom out"]');
  await bring(page, ORIGIN);

  // A card taken off while the box is drawn is not selected.
  const rest = await drawBox(page, ...AB);
  await outlines(page, [A, B], 'before the card is taken off');
  await page.evaluate(`document.querySelector('[aria-label="Remove ${B} from the board"]').click()`);
  await outlines(page, [A], 'the card taken off');
  await release(page, rest);
  await plain(page, A, 'a box whose second card was taken off');
  await sleep(SAVE_MS);
  await page.press('z', CTRL);
  await page.waitFor(`!!document.querySelector('${node(B)}')`, 'the card back');

  // A change of the size of the board's area, as by a toolbar that gets a row, calls the box off.
  await box(page, ...AB);
  const resized = await drawBox(page, ...ALL);
  await outlines(page, [A, B, C], 'before the board changes its size');
  await page.evaluate(`document.querySelector('.canvas-toolbar').style.paddingBottom = '40px'`);
  await eventually(() => boxOf(page), (b) => b === null, () => 'the box is left after the board changed its size');
  await outlines(page, [A, B], 'a box called off by a resize');
  await release(page, resized);
  await grouped(page, [A, B], 'the release after a resize');
  await page.evaluate(`document.querySelector('.canvas-toolbar').style.paddingBottom = ''`);
}

/** A press on the empty board that ends a folder's rename leaves the focus on the board, not on the folder's row. */
async function afterRename({ page }: Target): Promise<void> {
  await page.click('.create-row button', '+ Folder');
  await page.waitFor(`document.activeElement?.classList.contains('folder-name-input')`, 'the new folder’s name, to type');
  await page.press('a', CTRL);
  await page.type('F96 Folder');
  await page.clickAt(await bareAt(page, await spot(page, TOP_LEFT)));
  await page.waitFor(`!!${FOLDER_ROW('F96 Folder')} && !document.querySelector('.folder-name-input')`, 'the folder named');
  await page.press('a', CTRL);
  await eventually(() => seen(page), (s) => s.pressed === [A, B, C].join(', '), (s) => `Ctrl+A after the rename: ${JSON.stringify(s)}`);
  const ring = await page.evaluate<string>(`getComputedStyle(document.querySelector('.canvas-viewport')).outlineStyle`);
  expect(ring === 'none', `the board shows a focus ring: ${ring}`);
  await page.evaluate(`document.querySelector('[aria-label="Delete folder F96 Folder"]').click()`);
  await page.waitFor(`!${FOLDER_ROW('F96 Folder')}`, 'the folder deleted');
}

async function keys({ page }: Target): Promise<void> {
  // Ctrl+A on the board or on nothing: every card and placed hub, out of view too, in both positions.
  await page.evaluate(`window.addEventListener('keydown', (e) => { if (e.key === 'a') window.f96Taken = e.defaultPrevented; })`);
  const all = async (what: string) => {
    await select(page, A);
    if (what.endsWith('nothing')) await page.evaluate('document.activeElement.blur()');
    await page.press('a', CTRL);
    const s = await eventually(() => seen(page), (s) => / selected$/.test(s.count), (s) => `Ctrl+A ${what}: ${JSON.stringify(s)}`);
    expect(s.pressed === [A, B, C].join(', ') && !s.pressed.includes(HUB), `Ctrl+A ${what} took ${s.pressed}`);
    expect(await page.evaluate<boolean>('window.f96Taken'), `Ctrl+A ${what} is left to the browser too`);
    // The three, the card far out of view, and what other flows have there.
    expect(Number.parseInt(s.count) >= 4, `Ctrl+A ${what}: only ${s.count}`);
  };
  await all('with a card focused, in Select');
  await page.click(tool('Move view'));
  await all('with nothing focused');
  await bring(page, { x: ORIGIN.x + 2000, y: ORIGIN.y });
  await eventually(() => seen(page), (s) => s.pressed.includes(FAR), (s) => `the card out of view is not in the group: ${s.pressed}`);
  await bring(page, ORIGIN);
  // In a field, the list or the Inspector the key is what it was.
  const elsewhere = async (what: string, focus: string) => {
    await select(page, what === 'in the Inspector' ? HUB : A, what === 'in the Inspector' ? HUB_ID : A);
    await page.waitFor(`!!document.querySelector(${JSON.stringify(focus)})`, what);
    await page.evaluate(`document.querySelector(${JSON.stringify(focus)}).focus(); window.f96Taken = null`);
    await page.press('a', CTRL);
    await sleep(200);
    // The editor takes the key itself, so only the group says whether the board did.
    const taken = what !== 'in the Inspector' && (await page.evaluate('window.f96Taken')) !== false;
    expect(!taken && (await seen(page)).count === '', `Ctrl+A ${what} was taken by the board`);
  };
  await elsewhere('in a field', '.list-pane input');
  await elsewhere('on a row of the list', '.item-row.selected button');
  await elsewhere('in the Inspector', EDITOR);

  // A press on the empty board takes the focus off a field: what was typed is saved, and keys don't go there.
  await page.click(tool('Select'));
  await page.click(EDITOR);
  await page.type('typed before a box');
  const pressed = await drawBox(page, ...AB);
  // Looked at before the release: a group hides the Inspector, which would take the focus off by itself.
  expect(!(await page.evaluate<boolean>(`!!document.activeElement.closest('input, [contenteditable="true"]')`)), 'the field keeps the focus');
  await page.type('zz');
  await release(page, pressed);
  await grouped(page, [A, B], 'a box while a field has the focus');
  await sleep(SAVE_MS);
  await reload(page);
  await showWhiteboard(page);
  expect((await onTool(page)) === 'Move view', 'the switch was saved: a restart shows it on Select');
  await select(page, HUB, HUB_ID);
  await eventually(() => page.evaluate<string>(`document.querySelector('${EDITOR}')?.textContent ?? ''`), (t) => t.includes('typed before a box') && !t.includes('zz'), (t) => `what was typed is stored as "${t}"`);

  // Kept while the app is open, after a switch of the view too.
  await page.click(tool('Select'));
  await showEditor(page);
  await showWhiteboard(page);
  expect((await onTool(page)) === 'Select', 'the switch was not kept after a change of view');
}

/** At 901 px the side panes are at their widest and the board at its narrowest, about 261 px. */
async function narrow({ page }: Target): Promise<void> {
  const toolbar = () =>
    page.evaluate<{ width: number; words: boolean; icons: boolean; cut: string[]; names: string }>(`(() => {
      const bar = document.querySelector('.canvas-toolbar');
      const edge = bar.getBoundingClientRect();
      const buttons = [...bar.querySelectorAll('button')];
      const shown = (selector) => [...bar.querySelectorAll(selector)].every((e) => e.getBoundingClientRect().width > 0);
      return {
        width: edge.width,
        words: shown('.tool-switch .word'),
        icons: shown('.tool-switch svg'),
        cut: buttons.filter((b) => {
          const r = b.getBoundingClientRect();
          return r.left < edge.left || r.right > edge.right + 0.5 || (b.matches('.canvas-add') ? r.width < 50 : b.scrollWidth > b.clientWidth);
        }).map((b) => b.getAttribute('aria-label') ?? b.textContent),
        names: buttons.slice(0, 2).map((b) => b.getAttribute('aria-label')).join(),
      };
    })()`);
  await page.clickAt(await rowCenter(page, LONG));
  await page.waitFor(`!!document.querySelector('.canvas-add')`, '"+ Add"');
  const set = (width: number) => page.send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
  try {
    for (const width of [1400, 1028, 901]) {
      await set(width);
      await sleep(200);
      const bar = await toolbar();
      const wide = bar.width > 420;
      expect(bar.words === wide && bar.icons === !wide, `at ${width} px, a board of ${bar.width}: words ${bar.words}, icons ${bar.icons}`);
      expect(bar.cut.length === 0, `at ${width} px, a board of ${bar.width}, cut off: ${bar.cut}`);
      expect(bar.names === 'Move view,Select', `the switch is named ${bar.names}`);
    }
    expect((await toolbar()).width < 280, 'the narrowest window was not reached');
  } finally {
    await page.send('Emulation.clearDeviceMetricsOverride');
    const viewport = /^(\d+)x(\d+)$/.exec(process.env.E2E_VIEWPORT ?? '');
    if (viewport) await page.send('Emulation.setDeviceMetricsOverride', { width: Number(viewport[1]), height: Number(viewport[2]), deviceScaleFactor: 1, mobile: false });
  }
}

/** On a painted board a box is one element more, however many cards it touches. */
async function boxOnPaintedBoard(page: Page): Promise<void> {
  await page.click('.zoom-controls button', 'Fit');
  await page.waitFor(PAINTED, 'a painted board');
  await page.click(tool('Select'));
  /** A card of the grid (farBoard.ts). */
  const grid = (n: number) => ({ x: (n % 16) * 260, y: 9000 + Math.floor(n / 16) * 150 });
  const elements = async () => {
    await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
    await page.evaluate('document.activeElement.blur()');
    await sleep(200);
    return page.count('.canvas-viewport *');
  };
  const before = await elements();
  const outline = () => middleOf(page, { x: grid(0).x - 100, y: grid(0).y }).then((at) => paintedAt(page, at));
  const unmarked = await outline();
  const from = await bareAt(page, await middleOf(page, { x: -300, y: 8862 }));
  const to = await middleOf(page, grid(40));
  await page.mouse('mouseMoved', from, { button: 'none' });
  await page.mouse('mousePressed', from, { buttons: 1 });
  await page.mouse('mouseMoved', to, { buttons: 1 });
  await eventually(outline, (now) => now !== unmarked, () => 'a card in the box is not outlined in the painting');
  const during = await page.count('.canvas-viewport *');
  expect(during === before + 1, `a box on a painted board: ${during} elements, not ${before + 1}`);
  // A scroll under the resting pointer adds none either.
  await page.wheel(to, 10);
  await sleep(200);
  const scrolled = await page.count('.canvas-viewport *');
  expect(scrolled === before + 1, `a box scrolled on a painted board: ${scrolled} elements, not ${before + 1}`);
  await release(page, to);
  const s = await eventually(() => seen(page), (s) => / selected$/.test(s.count), (s) => `a box on a painted board: ${JSON.stringify(s)}`);
  expect(Number.parseInt(s.count) >= 27, `a box over 27 painted cards selected ${s.count}`);

  // A press on a painted card, with no move before it, is a press on that card and draws no box.
  const card = await middleOf(page, grid(60));
  await page.mouse('mousePressed', card, { buttons: 1 });
  await page.mouse('mouseMoved', { x: card.x + 30, y: card.y + 30 }, { buttons: 1 });
  expect((await boxOf(page)) === null, 'a press on a painted card drew a box');
  await page.press('Escape');
  await release(page, card);
  await page.click(tool('Move view'));
}

export const boardSelectFlows: Flow[] = [
  {
    id: 'F95',
    name: 'whiteboard: Ctrl or Shift and a click, or Space, select several cards: they are outlined and counted, the selection stays, and what is selected in the ordinary way, the empty board, Escape or a switch of the view ends it',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page } = target;
      await withOwnCards(target, () => onItsOwnCards(target));
      await onLargeBoard(target, () => onPaintedBoard(page));
    },
  },
  {
    id: 'F96',
    name: 'whiteboard: with "Select" on, a drag on the empty board draws a box that selects the cards it touches, and Ctrl+A selects every card; with "Move view" the drag moves the view',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page } = target;
      const check = async () => {
        await boxes(target);
        await calledOff(target);
        await whileDrawn(target);
        await afterRename(target);
        await keys(target);
        await narrow(target);
        await showWhiteboard(page);
        await page.click(tool('Move view'));
      };
      await withOwnCards(target, check, [{ id: 'e2e-f96-far', title: FAR, at: at(2000, 0) }, { id: 'e2e-f96-long', title: LONG }]);
      await onLargeBoard(target, () => boxOnPaintedBoard(page));
    },
  },
];
