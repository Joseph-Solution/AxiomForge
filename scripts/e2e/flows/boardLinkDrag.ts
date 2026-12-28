// The link handle of a card on the whiteboard: dragged onto another card it links the two (F103; decision #154).

import { VIEW_ID } from '../boardRows';
import { CTRL, sleep, type Page } from '../cdp';
import type { Target } from '../targets';
import { bring, ONE, onLargeBoard, PAINTED, TWO, middleOf, zoomTo } from './farBoard';
import { redo, undo } from './boardGroup';
import { click, grouped, node, placeOf, select } from './boardSelect';
import { BOTH, MENU_CLOSED, SAVE_MS, eventually, expect, holdWrites, reload, showEditor, showWhiteboard, writeRows, type Flow } from './helpers';

type Point = { x: number; y: number };
type Box = Point & { w: number; h: number };

const ORIGIN = { x: -16000, y: 9000 };
const at = (x: number, y: number) => ({ x: ORIGIN.x + x, y: ORIGIN.y + y });

const [SMALL, A, B, LOW, TOP, FAR, GONE, HUB] = ['F103 Small', 'F103 A', 'F103 B', 'F103 Low', 'F103 Top', 'F103 Far', 'F103 Gone', 'F103 Hub'];
// Lies beside B, drawn before it (by its id), under the part of B's × that sticks out.
const EDGE = 'F103 Aside';
const CARDS = [
  { name: EDGE, pos: at(202, 30) },
  { name: SMALL, pos: at(40, -130), size: { width: 120, height: 44 } },
  { name: A, pos: at(0, -40) },
  { name: B, pos: at(0, 90) },
  { name: LOW, pos: at(-20, -270) },
  { name: TOP, pos: at(60, -240) },
  { name: FAR, pos: at(0, 2000) },
  { name: GONE, pos: at(-230, 40) },
];
const idOf = (name: string) => `e2e-f103-${name.slice(5).toLowerCase()}`;
const MIDDLE = at(100, 40);
// On the large board, partly under its source and painted before it there.
const BESIDE = { id: 'e2e-g103-beside', name: 'F103 Beside', pos: { x: TWO.at.x + 130, y: TWO.at.y + 30 } };

export const rectOf = (page: Page, selector: string) =>
  page.evaluate<Box>(`(({ left, top, width, height }) => ({ x: left, y: top, w: width, h: height }))(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
export const centre = ({ x, y, w, h }: Box): Point => ({ x: x + w / 2, y: y + h / 2 });
const handle = (name: string) => `${node(name)} .node-link`;
const cardMiddle = async (page: Page, name: string) => centre(await rectOf(page, node(name)));

const links = (page: Page) => page.count('.canvas-edges path.edge');
const linksAre = (page: Page, n: number, what: string) => eventually(() => links(page), (now) => now === n, (now) => `${what}: ${now} lines, not ${n}`);
const lineShown = (page: Page) => page.evaluate<boolean>(`!!document.querySelector('.link-layer line')`);
export const marked = (page: Page) => page.evaluate<string | null>(`document.querySelector('.link-mark')?.dataset.target ?? null`);
const chooser = (page: Page) => page.evaluate<boolean>(`!!document.querySelector('.link-picker')`);
export const inspected = (page: Page) => page.evaluate<string>(`document.querySelector('.inspector-editor .title-input')?.getAttribute('placeholder') ?? ''`);
const linked = (page: Page, from: string, to: string, what: string) => eventually(() => inspected(page), (name) => name === `${from} → ${to}`, (name) => `${what}: the Inspector names "${name}", not ${from} → ${to}`);
const selectionSays = (page: Page) => page.evaluate<string>(`document.querySelector('.inspector-pane [role="status"]').textContent`);
/** Every card's place and size, as styled. */
export const layout = (page: Page) => page.evaluate<string>(`JSON.stringify([...document.querySelectorAll('.board-node')].map((n) => n.getAttribute('aria-label') + n.style.cssText).sort())`);

/** The middle of a card's handle, with the pointer on the card, checked to be what is there. */
export async function handleAt(page: Page, name: string): Promise<Point> {
  const card = await rectOf(page, node(name));
  await page.mouse('mouseMoved', { x: card.x + card.w / 2, y: card.y + Math.min(6, card.h / 3) }, { button: 'none' });
  const spot = centre(await rectOf(page, handle(name)));
  const hit = await page.evaluate<string>(`((e) => (e?.matches('.node-link') ? e.closest('.board-node').getAttribute('aria-label') : (e?.className ?? 'nothing')))(document.elementFromPoint(${spot.x}, ${spot.y}))`);
  expect(hit === name, `a press on the handle of ${name} would land on ${hit}`);
  return spot;
}
export const move = (page: Page, to: Point, extra: object = {}) => page.mouse('mouseMoved', to, { buttons: 1, ...extra });
export const up = (page: Page, to: Point, extra: object = {}) => page.mouse('mouseReleased', to, { buttons: 0, ...extra });
/** Presses the handle of `from` and takes it to `to`, the button still down, the line there to be seen. */
export async function pull(page: Page, from: string, to: Point, extra: object = {}): Promise<void> {
  const spot = await handleAt(page, from);
  await page.mouse('mousePressed', spot, { buttons: 1, ...extra });
  await move(page, { x: (spot.x + to.x) / 2, y: (spot.y + to.y) / 2 }, extra);
  await move(page, to, extra);
  await eventually(() => lineShown(page), (shown) => shown, () => `no line follows the drag from ${from}`);
}
async function drag(page: Page, from: string, to: string, extra: object = {}): Promise<void> {
  const spot = await cardMiddle(page, to);
  await pull(page, from, spot, extra);
  await eventually(() => marked(page), (id) => id === idOf(to), (id) => `over ${to} the marked card is ${id}`);
  await up(page, spot, extra);
}

/**
 * Waits until a write asked for now has landed. The store writes in turn, so whatever a gesture before this asked for
 * has landed too. A note is pinned and the pin undone: no step is left behind, though nothing can be redone after.
 */
export async function settled(page: Page): Promise<void> {
  const label = await page.evaluate<string>(`document.querySelector('.entity-list [aria-label^="Pin "]').getAttribute('aria-label')`);
  const pin = `[...document.querySelectorAll('.entity-list [aria-label^="Pin "]')].find((b) => b.getAttribute('aria-label') === ${JSON.stringify(label)})`;
  await page.evaluate(`${pin}.click()`);
  await page.waitFor(`${pin}?.title === 'Unpin'`, 'a later write did not land');
  await page.press('z', CTRL);
  await page.waitFor(`${pin}?.title === 'Pin to the top'`, 'the pin was not undone');
}

/** Between a drag and its release: nothing but the line and the mark has changed. After it: nothing was made. */
async function nothing(page: Page, what: string, act: () => Promise<void>): Promise<void> {
  const [lines, places, name] = [await links(page), await layout(page), await inspected(page)];
  await act();
  await settled(page);
  expect(!(await lineShown(page)) && !(await marked(page)), `${what}: the line or the mark stayed`);
  expect((await links(page)) === lines, `${what}: ${await links(page)} lines, not ${lines}`);
  expect((await layout(page)) === places, `${what}: a card moved or changed its size`);
  expect((await inspected(page)) === name, `${what}: the selection changed to "${await inspected(page)}"`);
  expect(!(await chooser(page)) && (await page.evaluate<boolean>(MENU_CLOSED)), `${what}: a menu or the chooser opened`);
}

async function start(page: Page, zoom = 1): Promise<void> {
  await page.click('.zoom-level');
  await bring(page, MIDDLE);
  if (zoom !== 1) await zoomTo(page, zoom, MIDDLE);
}

/** Where the handle is, how large it is, what has none, and a press without a drag. */
async function shownAndPressed({ page }: Target): Promise<void> {
  await start(page);
  expect((await page.count(handle(HUB))) === 0, 'a hub has a link handle');
  for (const [zoom, size] of [[1, 18], [0.5, 18], [0.35, 12.6], [2, 18]] as const) {
    await page.click('.zoom-level');
    await bring(page, at(100, -108));
    await zoomTo(page, zoom, at(100, -108));
    await handleAt(page, SMALL);
    const [mine, card] = [await rectOf(page, handle(SMALL)), await rectOf(page, node(SMALL))];
    expect(Math.abs(mine.w - size) < 0.6 && Math.abs(mine.h - size) < 0.6, `at ${zoom} the handle is ${mine.w} x ${mine.h}, not ${size}`);
    expect(Math.abs(centre(mine).x - card.x - card.w / 2) < 2 && Math.abs(centre(mine).y - card.y - card.h) < 2, `at ${zoom} the handle is not at the middle of the bottom edge`);
    for (const other of ['.node-remove', '.node-resize']) {
      const o = await rectOf(page, `${node(SMALL)} ${other}`);
      expect(mine.x + mine.w <= o.x || o.x + o.w <= mine.x || mine.y + mine.h <= o.y || o.y + o.h <= mine.y, `at ${zoom} the handle covers ${other}`);
    }
  }
  await start(page);
  // A press without a drag, by the mouse: the chooser, at the handle, with its field focused.
  const spot = await handleAt(page, A);
  const grip = await rectOf(page, handle(A));
  await page.clickAt(spot);
  await page.waitFor(`document.activeElement?.matches('.link-picker .move-picker-search')`, 'a press on the handle opened no chooser');
  const menu = await rectOf(page, '.block-menu');
  expect(Math.abs(menu.y - (grip.y + grip.h)) < 12 || Math.abs(menu.y + menu.h - grip.y) < 12, `the chooser is not at the handle: ${JSON.stringify([menu, grip])}`);
  await page.press('Escape');
  await page.waitFor(`!document.querySelector('.link-picker')`, 'Escape closed the chooser');
  // A double-click doesn't open the note.
  await page.clickAt(await handleAt(page, A));
  await page.clickAt(spot, { clickCount: 2 });
  await sleep(300);
  expect((await page.count('.canvas-viewport')) === 1, 'a double-click on the handle opened the note');
  await page.press('Escape');
  await page.waitFor(`!document.querySelector('.link-picker')`, 'the chooser closed after a double-click');
  // The keyboard: a button, as × is.
  for (const key of ['Enter', ' ']) {
    await page.evaluate(`document.querySelector(${JSON.stringify(handle(A))}).focus()`);
    await page.press(key);
    await page.waitFor(`!!document.querySelector('.link-picker')`, `${JSON.stringify(key)} on the focused handle opened no chooser`);
    await page.press('Escape');
    await page.waitFor(`!document.querySelector('.link-picker')`, 'the chooser closed');
  }
}

/** A drag at 100%, 50% and 35% on the smallest card; a pen; what it leaves; undo and redo; already linked. */
async function dragged({ page }: Target): Promise<void> {
  for (const zoom of [1, 0.5, 0.35]) {
    await start(page, zoom);
    const [before, places] = [await links(page), await layout(page)];
    const to = await cardMiddle(page, B);
    await pull(page, SMALL, to);
    expect((await page.evaluate<string>(`getComputedStyle(document.querySelector('${handle(SMALL)}')).opacity`)) === '1', `at ${zoom} the handle vanished in mid-drag`);
    expect((await marked(page)) === idOf(B), `at ${zoom} B is not marked`);
    await up(page, to);
    await linked(page, SMALL, B, `a drag at ${zoom}`);
    await linksAre(page, before + 1, `a drag at ${zoom}`);
    expect((await layout(page)) === places, `a drag at ${zoom} moved a card`);
    await undo(page);
    await linksAre(page, before, `the undo at ${zoom}`);
    await redo(page);
    await linksAre(page, before + 1, `the redo at ${zoom}`);
    await undo(page);
    await linksAre(page, before, `the undo again at ${zoom}`);
  }
  await start(page);
  const before = await links(page);
  // Of two cards on top of each other, the one drawn on top: asked of the page, at a point inside both.
  const [under, over] = [await rectOf(page, node(LOW)), await rectOf(page, node(TOP))];
  const both = { x: (over.x + under.x + under.w) / 2, y: (over.y + under.y + under.h) / 2 };
  const top = await page.evaluate<string>(`document.elementFromPoint(${both.x}, ${both.y}).closest('.board-node').getAttribute('aria-label')`);
  expect(top === LOW || top === TOP, `no card of the two at the point: ${top}`);
  await pull(page, A, both, { pointerType: 'pen' });
  await eventually(() => marked(page), (id) => id === idOf(top), (id) => `over two cards the marked one is ${id}, not ${top}`);
  await up(page, both, { pointerType: 'pen' });
  await linked(page, A, top, 'a pen onto two cards');
  await linksAre(page, before + 1, 'a pen drag');
  await undo(page);
  await linksAre(page, before, 'its undo');

  // The upper card's corner is rounded: there the page shows the card beneath.
  expect(top === TOP, `the card drawn on top is ${top}`);
  const corner = { x: over.x + 1, y: over.y + 1 };
  const hit = () => page.evaluate<string>(`document.elementFromPoint(${corner.x}, ${corner.y}).closest('.board-node').getAttribute('aria-label')`);
  expect((await hit()) === LOW, `the corner of ${TOP} shows ${await hit()}`);
  await pull(page, A, corner);
  expect((await marked(page)) === idOf(LOW), `at the corner of ${TOP} the marked card is ${await marked(page)}`);
  await up(page, corner);
  await linked(page, A, LOW, 'a drop at a rounded corner');
  await undo(page);
  await linksAre(page, before, 'its undo');

  // A card's × is that card, also where it sticks out over another.
  await pull(page, A, await cardMiddle(page, B));
  const b = await rectOf(page, node(B));
  const cross = { x: b.x + b.w + 6, y: b.y - 4 };
  await move(page, cross);
  const shows = await page.evaluate<string>(`((e) => (e.matches('.node-remove') ? e.closest('.board-node').getAttribute('aria-label') : e.className))(document.elementFromPoint(${cross.x}, ${cross.y}))`);
  expect(shows === B, `the point beside ${B} shows ${shows}, not its ×`);
  const edge = await rectOf(page, node(EDGE));
  expect(cross.x > edge.x && cross.y > edge.y && cross.y < edge.y + edge.h, `${EDGE} is not under that point`);
  expect((await marked(page)) === idOf(B), `over the × of ${B} the marked card is ${await marked(page)}`);
  await up(page, cross);
  await linked(page, A, B, 'a drop on a card’s ×');
  await undo(page);
  await linksAre(page, before, 'its undo');

  // Let go away from the last move: the release says which card.
  await pull(page, A, await cardMiddle(page, SMALL));
  await up(page, await cardMiddle(page, B));
  await linked(page, A, B, 'a release away from the last move');
  await undo(page);
  await linksAre(page, before, 'its undo');
  // Far from the press with no move at all: a drag, not a press.
  await page.mouse('mousePressed', await handleAt(page, A), { buttons: 1 });
  await up(page, await cardMiddle(page, B));
  await linked(page, A, B, 'a release with no move');
  expect(!(await chooser(page)), 'a release far from the press opened the chooser');
  await undo(page);
  await linksAre(page, before, 'its undo');

  await pull(page, A, both);
  await up(page, both);
  await linked(page, A, top, 'the link made again');
  // Already linked: it is selected again, with no second line and no step.
  await click(page, B);
  await drag(page, A, top);
  await linked(page, A, top, 'a drag between two linked cards');
  await page.waitFor(`document.querySelector('.toast:not(.toast-error) span')?.textContent.includes('already linked')`, 'no message for a link that was there');
  await linksAre(page, before + 1, 'a drag between two linked cards');
  await undo(page);
  await linksAre(page, before, 'one undo after the drag that made nothing');
}

/** Every place where letting go does nothing, and every way of calling it off. A link made first is what a leaked undo would take. */
async function doesNothing({ page }: Target): Promise<void> {
  await start(page);
  const before = await links(page);
  await drag(page, A, B);
  await linksAre(page, before + 1, 'the link made first');
  await select(page, SMALL);

  const bare = await page.evaluate<Point>(`(() => { const r = document.querySelector('.canvas-viewport').getBoundingClientRect(); return { x: r.right - 12, y: r.bottom - 90 }; })()`);
  const own = await cardMiddle(page, A);
  const dot = centre(await rectOf(page, '.edge-label button'));
  const list = centre(await rectOf(page, '.entity-list'));
  for (const [what, to] of [['on the card itself', own], ['on a line', dot], ['on the empty board', bare], ['outside the board', list], ['outside the window', { x: -20, y: -20 }]] as const) {
    await nothing(page, `let go ${what}`, async () => {
      await pull(page, A, to);
      expect((await marked(page)) === null, `${what}: something is marked`);
      await up(page, to);
    });
  }
  // What floats over a card: a title field over the board, and a menu or a message over the window.
  const target = await cardMiddle(page, B);
  for (const [what, parent, name] of [['a title field', '.canvas-viewport', 'new-note'], ['a menu', 'body', 'block-menu']] as const) {
    await nothing(page, `let go on ${what}`, async () => {
      await pull(page, SMALL, bare);
      await page.evaluate(`(() => { const e = document.createElement('div'); e.id = 'e2e-float'; e.className = '${name}'; e.style.cssText = 'position:fixed;left:${target.x - 20}px;top:${target.y - 10}px;width:40px;height:20px;z-index:99;background:red'; document.querySelector('${parent}').append(e); })()`);
      // The stand-in looks like a menu to what counts menus: gone before the checks.
      await move(page, target);
      const seen = await marked(page);
      await up(page, target);
      await page.evaluate(`document.getElementById('e2e-float').remove()`);
      expect(seen === null, `${what}: the card under it is marked`);
    });
  }

  const offs: [string, (to: Point) => Promise<void>][] = [
    ['Escape', () => page.press('Escape')],
    ['Ctrl+Z', () => page.press('z', CTRL)],
    ['a right press without a move', async (to) => {
      await page.mouse('mousePressed', to, { button: 'right', buttons: 3 });
      await up(page, to, { buttons: 2 }); // the left one first: the right one's release then asks for a menu
      await page.mouse('mouseReleased', to, { button: 'right', buttons: 0 });
    }],
    ['a right button on a move', (to) => move(page, { x: to.x + 3, y: to.y }, { button: 'right', buttons: 3 })],
    ['the main button let go while the middle one is held', async (to) => {
      await page.mouse('mousePressed', to, { button: 'middle', buttons: 5 });
      await up(page, to, { buttons: 4 });
      await page.mouse('mouseReleased', to, { button: 'middle', buttons: 0 });
    }],
    ['a lost capture', () => page.evaluate(`document.querySelector('.canvas-viewport').releasePointerCapture(1)`).then(() => move(page, target))],
    ['the window left', () => page.evaluate(`window.dispatchEvent(new Event('blur'))`).then(() => {})],
    // Any other change to the board: a card taken off it.
    ['a card taken off', () => page.evaluate(`document.querySelector('${node(HUB)} .node-remove').click()`).then(() => {})],
  ];
  for (const [what, callOff] of offs) {
    const lines = await links(page);
    const name = await inspected(page);
    await pull(page, SMALL, target);
    await callOff(target);
    await eventually(() => lineShown(page), (shown) => !shown, () => `${what} didn’t call the drag off`);
    await move(page, { x: target.x + 2, y: target.y });
    expect(!(await lineShown(page)), `${what}: moving on brought the line back`);
    await up(page, target);
    await settled(page);
    expect((await links(page)) === lines && (await inspected(page)) === name, `${what}: something was made or selected`);
    expect(!(await chooser(page)) && (await page.evaluate<boolean>(MENU_CLOSED)), `${what}: a menu or the chooser opened`);
  }
  await undo(page); // of the card taken off: that was a step
  await page.waitFor(`!!document.querySelector('${node(HUB)}')`, 'the hub is back');
  // The card it began on goes away, its note to the Trash from the list; another going away leaves the drag on.
  await pull(page, A, target);
  await page.evaluate(`document.querySelector('[aria-label="Delete ${GONE}"]').click()`);
  await page.waitFor(`!document.querySelector('${node(GONE)}')`, 'the other card left the board');
  await move(page, { x: target.x + 2, y: target.y });
  expect((await lineShown(page)) && (await marked(page)) === idOf(B), 'a reload of the board ended the drag');
  await page.evaluate(`document.querySelector('[aria-label="Delete ${A}"]').click()`);
  await page.waitFor(`!document.querySelector('${node(A)}')`, 'the card the drag began on left the board');
  await eventually(() => lineShown(page), (shown) => !shown, () => 'the drag of a card that went away goes on');
  // With the button still down: Ctrl+Z is an undo, not what calls off a drag that is over.
  await undo(page);
  await page.waitFor(`!!document.querySelector('${node(A)}')`, 'Ctrl+Z after the card went away did not undo: its drag was still on');
  await up(page, target);
  await undo(page);
  await page.waitFor(`!!document.querySelector('${node(GONE)}')`, 'both notes back');
  // The one step since: the link made first, which nothing above took away.
  await linksAre(page, before + 1, 'after all that');
  await undo(page);
  await linksAre(page, before, 'the undo of the link made first');
}

/** A scroll and a zoom in mid-drag, a group, and two drags while the first write is held. */
async function onTheWay({ page, platform }: Target): Promise<void> {
  await start(page);
  const before = await links(page);
  const from = await cardMiddle(page, B);
  await pull(page, SMALL, from);
  // The same pointer, the board scrolled and zoomed under it until the far card is there. Without the focus, the
  // card the drag began on is taken out of the page once it is out of view.
  await page.evaluate('document.activeElement.blur()');
  // The wheel turned until the far card is under the pointer: how far a step scrolls depends on the display's scale.
  const wheel = (deltaY: number, modifiers = 0) => page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: from.x, y: from.y, deltaX: 0, deltaY, modifiers, buttons: 1 });
  const farOff = () => page.evaluate<number>(`(() => { const m = new DOMMatrix(getComputedStyle(document.querySelector('.canvas-world')).transform); return document.querySelector('.canvas-viewport').getBoundingClientRect().top + m.f + ${at(0, 2000).y + 38} * m.a - ${from.y}; })()`);
  for (let tries = 0; tries < 6 && Math.abs(await farOff()) > 10; tries++) {
    await wheel(await farOff());
    await sleep(100);
  }
  await page.waitFor(`!!document.querySelector('${node(FAR)}') && !document.querySelector('${node(SMALL)}')`, 'the far card never came into view, or the source stayed in the page');
  await wheel(120, CTRL);
  await sleep(200);
  await eventually(() => marked(page), (id) => id === idOf(FAR), (id) => `a scroll and a zoom brought the far card under the pointer, and the marked card is ${id}`);
  const lineEnd = () => page.evaluate<Point>(`(() => { const l = document.querySelector('.link-layer line'), r = document.querySelector('.link-layer').getBoundingClientRect(); return { x: l.x2.baseVal.value + r.left, y: l.y2.baseVal.value + r.top }; })()`);
  const under = async (spot: Point, what: string) => {
    const end = await lineEnd();
    expect(Math.hypot(end.x - spot.x, end.y - spot.y) < 1.5, `${what} the line ends ${JSON.stringify(end)}, not under the pointer ${JSON.stringify(spot)}`);
  };
  expect(await lineShown(page), 'the drag ended when the card it began on left the page');
  await under(from, 'after a scroll and a zoom');
  const goal = { x: from.x + 6, y: from.y + 4 };
  const places = await layout(page);
  await move(page, goal);
  await eventually(() => marked(page), (id) => id === idOf(FAR), (id) => `after a scroll and a zoom the marked card is ${id}`);
  await under(goal, 'at the far card');
  expect((await layout(page)) === places, 'the drag moved a card');
  await up(page, goal);
  await linked(page, SMALL, FAR, 'a drag to a card that was out of view');
  await linksAre(page, before + 1, 'a drag to a card that was out of view');
  await undo(page);
  await linksAre(page, before, 'its undo');

  // A group stays when the drag is called off, and ends when a link is made.
  await start(page);
  await select(page, A);
  await click(page, B, CTRL);
  await grouped(page, [A, B], 'a group of two');
  const where = [await placeOf(page, A), await placeOf(page, B)];
  await pull(page, A, await cardMiddle(page, SMALL));
  await page.press('Escape');
  await up(page, await cardMiddle(page, SMALL));
  await grouped(page, [A, B], 'a drag called off');
  await drag(page, A, SMALL);
  await linked(page, A, SMALL, 'a drag from a card of the group');
  await eventually(() => selectionSays(page), (says) => says === '', (says) => `the group did not end: ${says}`);
  expect((await placeOf(page, A)) === where[0] && (await placeOf(page, B)) === where[1], 'a drag from a group moved it');
  await undo(page);
  await linksAre(page, before, 'its undo');

  // Two quick drags while the first write is held: both land.
  await sleep(SAVE_MS);
  const letGo = await holdWrites(page, platform);
  try {
    await drag(page, A, B);
    await drag(page, B, SMALL);
    await sleep(200);
    expect((await links(page)) === before, 'a held write drew a line');
  } finally {
    await letGo();
  }
  await linksAre(page, before + 2, 'two drags with the first write held');
  await linked(page, B, SMALL, 'the second of them stays selected');
  await undo(page);
  await undo(page);
  await linksAre(page, before, 'their undo');

  // The group ends at once, as with a link chosen by name, and a group chosen while the link is being saved stays.
  await sleep(SAVE_MS);
  await select(page, A);
  await click(page, B, CTRL);
  const release = await holdWrites(page, platform);
  try {
    await drag(page, A, SMALL);
    await eventually(() => selectionSays(page), (says) => says === '', (says) => `a drag didn’t end the group at once: ${says}`);
    await click(page, B, CTRL);
    await click(page, SMALL, CTRL);
    await eventually(() => selectionSays(page), (says) => says !== '', () => 'no group was made while the write was held');
  } finally {
    await release();
  }
  await linksAre(page, before + 1, 'a link saved after a group was chosen');
  await sleep(300);
  expect((await selectionSays(page)) !== '', 'the link’s arrival ended a group chosen since');
  await page.press('Escape');
  await undo(page);
  await linksAre(page, before, 'its undo');
}

/** A finger: a tap, a tap on the handle, a drag, and a second finger on the empty board. */
async function byFinger({ page }: Target): Promise<void> {
  await start(page);
  const touch = (type: string, ...points: Point[]) => page.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, id) => ({ ...p, id })) });
  const tap = async (spot: Point) => {
    await touch('touchStart', spot);
    await touch('touchEnd');
    await sleep(250);
  };
  await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
  await page.evaluate('document.activeElement.blur()');
  const before = await links(page);
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  try {
    const small = await rectOf(page, node(SMALL));
    await tap({ x: small.x + small.w / 2, y: small.y + 10 });
    const spot = centre(await rectOf(page, handle(SMALL)));
    const lands = await page.evaluate<boolean>(`!!document.elementFromPoint(${spot.x}, ${spot.y})?.matches('.node-link')`);
    expect(lands, 'a finger on the handle would land elsewhere');
    await tap(spot);
    expect(await chooser(page), 'a tap on the handle opened no chooser, or it closed at once');
    await page.press('Escape');
    await page.waitFor(`!document.querySelector('.link-picker')`, 'the chooser closed');

    const target = await cardMiddle(page, B);
    const bare = await page.evaluate<Point>(`(() => { const r = document.querySelector('.canvas-viewport').getBoundingClientRect(); return { x: r.right - 12, y: r.bottom - 90 }; })()`);
    const places = await layout(page);
    await touch('touchStart', spot);
    await touch('touchMove', target);
    await eventually(() => marked(page), (id) => id === idOf(B), (id) => `a finger over B marks ${id}`);
    await touch('touchStart', target, bare);
    await eventually(() => lineShown(page), (shown) => !shown, () => 'a second finger on the empty board didn’t call the drag off');
    await touch('touchMove', target, { x: bare.x - 40, y: bare.y - 40 });
    await touch('touchEnd');
    await settled(page);
    expect((await links(page)) === before && (await layout(page)) === places, 'after a second finger: a link, or a card moved');
    expect((await placeOf(page, B)) !== '' && (await cardMiddle(page, B)).x === target.x, 'the second finger panned the board');
    expect((await page.evaluate<boolean>(MENU_CLOSED)) && !(await chooser(page)), 'after a second finger: a menu');

    // A second finger beside the board calls it off too.
    const list = centre(await rectOf(page, '.entity-list'));
    await tap({ x: small.x + small.w / 2, y: small.y + 10 });
    await touch('touchStart', centre(await rectOf(page, handle(SMALL))));
    await touch('touchMove', target);
    await eventually(() => marked(page), (id) => id === idOf(B), (id) => `a finger over B marks ${id}`);
    await touch('touchStart', target, list);
    await eventually(() => lineShown(page), (shown) => !shown, () => 'a second finger beside the board didn’t call the drag off');
    await touch('touchEnd');
    await settled(page);
    expect((await links(page)) === before, 'after a second finger beside the board: a link');

    await tap({ x: small.x + small.w / 2, y: small.y + 10 });
    await touch('touchStart', centre(await rectOf(page, handle(SMALL))));
    await touch('touchMove', target);
    await eventually(() => lineShown(page), (shown) => shown, () => 'no line follows the finger');
    await page.clickAt(target, { button: 'right' });
    await eventually(() => lineShown(page), (shown) => !shown, () => 'a mouse’s right press didn’t call a finger’s drag off');
    await sleep(150);
    expect(await page.evaluate<boolean>(MENU_CLOSED), 'the right press that called a drag off opened a menu');
    await touch('touchEnd');
    await settled(page);
    expect((await links(page)) === before, 'a drag called off by the right button made a link');
    // What began first goes on: with a card held by one finger, a second on a handle draws nothing.
    await tap({ x: small.x + small.w / 2, y: small.y + 10 });
    const shownHandle = centre(await rectOf(page, handle(SMALL)));
    const b = await placeOf(page, B);
    await touch('touchStart', target);
    await touch('touchMove', { x: target.x + 20, y: target.y + 20 });
    await touch('touchStart', { x: target.x + 20, y: target.y + 20 }, shownHandle);
    await touch('touchMove', { x: target.x + 30, y: target.y + 30 }, { x: target.x, y: target.y - 10 });
    expect(!(await lineShown(page)), 'a second finger on a handle began a link drag during a card drag');
    await eventually(() => placeOf(page, B), (now) => now !== b, () => 'the card drag didn’t go on beside a second finger on a handle');
    await touch('touchEnd');
    await settled(page);
    expect((await links(page)) === before, 'a second finger on a handle made a link');
    await undo(page);
    await eventually(() => placeOf(page, B), (now) => now === b, () => 'the card drag was not undone');
    await tap({ x: small.x + small.w / 2, y: small.y + 10 });
    await touch('touchStart', centre(await rectOf(page, handle(SMALL))));
    await touch('touchMove', target);
    await touch('touchEnd');
    await linked(page, SMALL, B, 'a drag by a finger');
    await linksAre(page, before + 1, 'a drag by a finger');
  } finally {
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
  await undo(page);
  await linksAre(page, before, 'its undo');
}

/** A large board: a move of the pointer draws nothing again, and a zoom in mid-drag across 35% goes on. */
async function painted({ page }: Target): Promise<void> {
  // Both cards in view: they are 1,200 apart.
  const between = { x: TWO.at.x + 100, y: (TWO.at.y + ONE.at.y) / 2 };
  await bring(page, between);
  await zoomTo(page, 0.4, between);
  const source = await middleOf(page, TWO.at);
  await page.mouse('mouseMoved', source, { button: 'none' });
  await page.waitFor(`!!document.querySelector('.board-node[aria-label="${TWO.name}"] .node-link')`, 'the source has no handle');
  await pull(page, TWO.name, { x: source.x + 60, y: source.y + 60 });
  await zoomTo(page, 0.34, between);
  await page.waitFor(PAINTED, 'the board is not painted below 35%');
  expect(await lineShown(page), 'the zoom ended the drag');
  // The source has the focus and is shown over the card beside it: letting go there is on itself.
  const overlap = await middleOf(page, { x: TWO.at.x + 65, y: TWO.at.y + 17 });
  await move(page, overlap);
  expect((await marked(page)) === null, `over the source the marked card is ${await marked(page)}`);
  await up(page, overlap); // that nothing was written is checked at the end, after a later write
  // Without the focus and the pointer's element it is the other card that lies on top there, as painted.
  await page.evaluate('document.activeElement.blur()');
  await page.mouse('mouseMoved', overlap, { button: 'none' });
  await page.waitFor(`document.elementFromPoint(${overlap.x}, ${overlap.y}).closest('.board-node')?.getAttribute('aria-label') === '${BESIDE.name}'`, 'the card beside is not painted over the source');
  await zoomTo(page, 0.4, between);
  await page.mouse('mouseMoved', source, { button: 'none' });
  await pull(page, TWO.name, { x: source.x + 60, y: source.y + 60 });
  await zoomTo(page, 0.34, between);
  expect((await page.evaluate<string>(`[...document.querySelectorAll('.node-link')].map((e) => getComputedStyle(e).display).join()`)).replaceAll('none', '').replaceAll(',', '') === '', 'a painted board shows a link handle');
  const goal = await middleOf(page, ONE.at);
  await move(page, goal);
  await eventually(() => marked(page), (id) => id === ONE.id, (id) => `on the painted board the marked card is ${id}, not ${ONE.id}`);
  // The board's element is given new props by every draw of the Whiteboard, which draws BoardLayer and FarLayer; the canvas is cleared by every painting.
  await page.evaluate(`(() => {
    const world = document.querySelector('.canvas-world'), key = Object.keys(world).find((k) => k.startsWith('__reactProps'));
    const context = document.querySelector('.canvas-far').getContext('2d'), clear = context.clearRect;
    window.e2ePaints = 0;
    context.clearRect = function (...args) { window.e2ePaints++; return clear.apply(this, args); };
    const props = world[key];
    window.e2eDrawn = () => ({ again: world[key] !== props, paints: window.e2ePaints });
  })()`);
  for (let i = 1; i <= 6; i++) await move(page, { x: goal.x + i * 9, y: goal.y + i * 7 });
  await move(page, goal);
  await sleep(150);
  const drawn = await page.evaluate<{ again: boolean; paints: number }>('window.e2eDrawn()');
  expect(!drawn.again && drawn.paints === 0, `a move of the pointer drew the board again: ${JSON.stringify(drawn)}`);
  await up(page, goal);
  await linked(page, TWO.name, ONE.name, 'a drop on a painted card');
  await undo(page);
  await eventually(() => inspected(page), (name) => name !== `${TWO.name} → ${ONE.name}`, () => 'the painted link was not undone');
  // Letting go on the source wrote nothing: the link after it has landed, and the card has its old connection alone.
  await page.clickAt(await middleOf(page, TWO.at));
  await page.waitFor(`document.querySelector('.inspector-pane').textContent.includes('E2E Far link')`, 'the connections of the source are not shown');
  expect(!(await page.evaluate<string>(`document.querySelector('.inspector-pane').textContent`)).includes(BESIDE.name), 'letting go on the source linked the card under it');
}

export const boardLinkDragFlows: Flow[] = [
  {
    id: 'F103',
    name: 'whiteboard: a card’s link handle, dragged onto another card, links them; pressed, it opens the chooser; calling it off writes nothing',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page, platform } = target;
      const viewId = await page.evaluate<string>(VIEW_ID[platform]);
      const rows = seedRows(viewId);
      await showEditor(page);
      await writeRows(page, rows);
      try {
        await reload(page);
        await showWhiteboard(page);
        for (const part of [shownAndPressed, dragged, doesNothing, onTheWay, byFinger]) await timed(part.name, () => part(target));
        await timed('painted', () => onLargeBoard(target, () => painted(target)));
      } finally {
        await showEditor(page);
        await writeRows(page, rows, true);
        await reload(page);
      }
    },
  },
];

async function timed(name: string, part: () => Promise<void>): Promise<void> {
  const from = Date.now();
  await part().catch((failure: unknown) => {
    throw new Error(`${name}: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
  });
  console.log(`      F103 ${name}: ${Date.now() - from} ms`);
}

function seedRows(viewId: string) {
  const entity = (id: string, stamp: number, title: string, more: object = {}) => ({
    id, kind: 'note', title, parentId: null, content: '', props: {}, linkOrigin: null,
    createdAt: stamp, updatedAt: stamp, deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], ...more,
  });
  // Newest of all, so the list has the two notes that go to the Trash in view.
  const newest = Date.now();
  const entities: Array<Record<string, unknown> & { id: string }> = CARDS.map(({ name }, i) => entity(idOf(name), newest + i, name));
  entities.push(entity(idOf(HUB), newest - 1, HUB, { kind: 'relation', linkOrigin: 'explicit' }));
  const summaries = entities.map((e) => ({ id: e.id, kind: e.kind, title: e.title, firstLine: '', updatedAt: e.updatedAt, deleted: false, inline: false }));
  const placements = [...CARDS, { name: HUB, pos: at(20, 220), size: undefined }].map(({ name, pos, size }) => ({ viewId, entityId: idOf(name), ...pos, width: null, height: null, ...size, styleJson: '{}' }));
  entities.push(entity(BESIDE.id, newest - 2, BESIDE.name));
  summaries.push({ id: BESIDE.id, kind: 'note', title: BESIDE.name, firstLine: '', updatedAt: newest - 2, deleted: false, inline: false });
  placements.push({ viewId, entityId: BESIDE.id, ...BESIDE.pos, width: null, height: null, styleJson: '{}' });
  return { entities, summaries, roles: [] as Array<{ id: string; relationId: string }>, placements };
}
