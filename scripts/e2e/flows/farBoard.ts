// A large whiteboard zoomed far out: painted, with less detail (F76, F77; docs/architecture/canvas.md#zoomed-far-out).

import { VIEW_ID, boardRows } from '../boardRows';
import { CTRL, SHIFT, sleep, type Page } from '../cdp';
import { describePage } from '../describe';
import { BOTH, MENU_CLOSED, MENU_OPEN, SAVE_MS, eventually, expect, menuItems, reload, showEditor, showWhiteboard, writeRows, type Flow } from './helpers';
import type { Target } from '../targets';

type Point = { x: number; y: number };

/** Below what other flows put on the board, and so far down that Fit needs less than the 10% it once stopped at. */
const ORIGIN = { x: 0, y: 9000 };
const CARDS = 250;
/** Two cards of its own, away from the others and their hubs: nothing lies over them. */
export const ONE = { id: 'e2e-far-one', name: 'E2E Far one', at: { x: ORIGIN.x - 1400, y: ORIGIN.y } };
export const TWO = { id: 'e2e-far-two', name: 'E2E Far two', at: { x: ORIGIN.x - 1400, y: ORIGIN.y + 1200 } };
/** A titled link between the two, whose dot is halfway. */
const LINK = { id: 'e2e-far-link', name: 'E2E Far link', dot: { x: ORIGIN.x - 1300, y: ORIGIN.y + 638 } };
const BARE = { x: ORIGIN.x - 700, y: ORIGIN.y + 600 };

/** Puts a board of 252 cards and some 500 connections beside what is there, runs `check` on it, and takes it away again. */
export async function onLargeBoard({ page, platform }: Target, check: () => Promise<void>): Promise<void> {
  const viewId = await page.evaluate<string>(VIEW_ID[platform]);
  const rows = boardRows(viewId, CARDS, { id: 'e2e-far', name: 'E2E Far card', origin: ORIGIN });
  const [like] = rows.entities;
  for (const { id, name, at } of [ONE, TWO]) {
    rows.entities.push({ ...like, id, title: name, plainText: `${name} says this.` });
    rows.placements.push({ ...rows.placements[0], entityId: id, ...at });
  }
  rows.entities.push({ ...like, id: LINK.id, title: LINK.name, plainText: '', kind: 'relation', linkOrigin: 'explicit' });
  for (const [slot, { id }] of [ONE, TWO].entries()) {
    rows.roles.push({ id: `${LINK.id}-${slot}`, relationId: LINK.id, targetId: id, targetBlockId: null, roleName: slot ? 'target' : 'source', sortOrder: slot });
  }
  await showEditor(page);
  await writeRows(page, rows);
  try {
    await reload(page);
    await showWhiteboard(page);
    await largeBoardLoaded(page);
    await check();
  } catch (error) {
    // Before the board goes: what is reported of a failed flow is the page after it.
    const seen = await describePage(page, `${platform}-large-board`);
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n      on the large board:\n      ${seen.join('\n      ')}`, { cause: error });
  } finally {
    // At 100% again, for the flows after this one: a check can end in the editor, and the zoom is kept.
    await reload(page);
    await showWhiteboard(page);
    await page.click('.zoom-level');
    await eventually(() => zoomOf(page), (k) => k === 1, (k) => `the board is left at ${k}`);
    await sleep(SAVE_MS);
    await showEditor(page);
    await writeRows(page, rows, true);
    await reload(page);
  }
}

/**
 * Waits until the large board's cards are loaded: zoomed out as far as it goes, they are painted. **Fit** is disabled
 * until then. A turn of the wheel before the kept zoom is read is overwritten by
 * it, so the wheel is turned until the board is painted. Then 100% again, where the board was.
 */
async function largeBoardLoaded(page: Page): Promise<void> {
  const middle = await page.center('.canvas-viewport');
  await eventually(
    async () => {
      await page.wheel(middle, 3000, CTRL);
      return page.evaluate<boolean>(PAINTED);
    },
    (painted) => painted,
    () => 'the large board was not loaded',
  );
  await page.click('.zoom-level');
  await eventually(() => zoomOf(page), (k) => k === 1, (k) => `the board is at ${k}, not 100%`);
}

/** Where a place on the board is on the page, whatever draws it. */
const onPage = (page: Page, { x, y }: Point) =>
  page.evaluate<Point>(`(() => {
    const r = document.querySelector('.canvas-viewport').getBoundingClientRect();
    const m = new DOMMatrix(getComputedStyle(document.querySelector('.canvas-world')).transform);
    return { x: r.left + m.e + ${x} * m.a, y: r.top + m.f + ${y} * m.a };
  })()`);
/** The middle of a card put there. */
export const middleOf = (page: Page, at: Point) => onPage(page, { x: at.x + 100, y: at.y + 38 });
const zoomOf = (page: Page) => page.evaluate<number>(`new DOMMatrix(getComputedStyle(document.querySelector('.canvas-world')).transform).a`);
export const PAINTED = `!!document.querySelector('.canvas-far')`;
const drawnNodes = (page: Page) => page.count('.board-node');

/** The colour the canvas has at a place on the page, as "r,g,b,a"; a of 0: nothing painted. */
export const paintedAt = (page: Page, at: Point) =>
  page.evaluate<string>(`(() => {
    const canvas = document.querySelector('.canvas-far');
    const r = canvas.getBoundingClientRect();
    const ratio = canvas.width / r.width;
    // Read from a copy: the browser warns of a canvas on the graphics card that is read often.
    const copy = Object.assign(document.createElement('canvas'), { width: canvas.width, height: canvas.height }).getContext('2d', { willReadFrequently: true });
    copy.drawImage(canvas, 0, 0);
    return [...copy.getImageData(Math.round((${at.x} - r.left) * ratio), Math.round((${at.y} - r.top) * ratio), 1, 1).data].join(',');
  })()`);

/** Ctrl+scroll to this zoom, with this place of the board staying where it is on the page. */
export async function zoomTo(page: Page, zoom: number, around: Point): Promise<void> {
  const at = await onPage(page, around);
  // A few tries: how far a wheel step zooms depends on the display's scale.
  for (let tries = 0; tries < 6 && Math.abs((await zoomOf(page)) - zoom) >= 0.005; tries++) {
    await page.wheel(at, -Math.log(zoom / (await zoomOf(page))) / 0.002, CTRL);
    await sleep(100);
  }
  await eventually(() => zoomOf(page), (k) => Math.abs(k - zoom) < 0.01, (k) => `zoomed to ${k}, not ${zoom}`);
}

/** Scrolls this place of the board to the middle of the view. */
export async function bring(page: Page, place: Point): Promise<void> {
  const middle = await page.center('.canvas-viewport');
  const off = async () => {
    const at = await onPage(page, place);
    return { x: at.x - middle.x, y: at.y - middle.y };
  };
  // A few tries: how far a wheel step pans depends on the display's scale.
  for (let tries = 0; tries < 5 && Math.hypot((await off()).x, (await off()).y) > 20; tries++) {
    const { x, y } = await off();
    await page.wheel(middle, Math.round(x), SHIFT);
    await page.wheel(middle, Math.round(y));
    await sleep(100);
  }
  const { x, y } = await off();
  expect(Math.hypot(x, y) <= 20, `the board could not be scrolled to ${JSON.stringify(place)}: ${x}, ${y} away`);
}

/** The element under the pointer there says this name. */
export async function hoverSays(page: Page, at: Point, name: string | null, what: string): Promise<void> {
  await page.mouse('mouseMoved', at, { button: 'none' });
  await eventually(
    () => page.evaluate<string | null>(`document.elementFromPoint(${at.x}, ${at.y})?.closest('.board-node')?.getAttribute('title')?.split('\\n')[0] ?? null`),
    (title) => title === name,
    (title) => `${what}: the pointer is on ${JSON.stringify(title)}, not ${JSON.stringify(name)}`,
  );
}

export const farBoardFlows: Flow[] = [
  {
    id: 'F76',
    name: 'whiteboard: a large board zoomed far out is painted with less detail: Fit shows it whole, it follows the theme, and zoomed in the cards are back; a small board, or a page that can’t paint, keeps its cards',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page } = target;
      // A small board, as far out as it goes: elements, as ever.
      await showWhiteboard(page);
      await page.click('.zoom-level');
      const middle = await page.center('.canvas-viewport');
      await page.wheel(middle, 3000, CTRL);
      await page.waitFor(`document.querySelector('.zoom-level').textContent.trim() === '2%'`, 'the lowest zoom');
      expect(!(await page.evaluate<boolean>(PAINTED)) && (await drawnNodes(page)) > 0, 'a small board is painted when zoomed out');
      await page.click('.zoom-level');

      await onLargeBoard(target, async () => {
        await page.waitFor(`!${PAINTED}`, 'elements at 100%');
        await page.click('.zoom-controls button', 'Fit');
        await page.waitFor(PAINTED, 'the painted board');
        const zoom = await zoomOf(page);
        expect(zoom < 0.1, `Fit stopped at ${zoom}`);
        // Whole: its first and last cards are in view.
        const view = await page.evaluate<{ left: number; top: number; right: number; bottom: number }>(`(({ left, top, right, bottom }) => ({ left, top, right, bottom }))(document.querySelector('.canvas-viewport').getBoundingClientRect())`);
        for (const at of [ONE.at, { x: ORIGIN.x + 15 * 260 + 200, y: ORIGIN.y + 15 * 150 + 76 }]) {
          const p = await onPage(page, at);
          expect(p.x > view.left && p.x < view.right && p.y > view.top && p.y < view.bottom, `Fit left ${JSON.stringify(at)} out of view`);
        }
        await page.mouse('mouseMoved', { x: 5, y: 5 }, { button: 'none' });
        await eventually(() => drawnNodes(page), (n) => n === 0, (n) => `${n} cards are elements, with nothing pointed at`);

        // Painted where the cards are, and nowhere else; again in the other theme.
        await zoomTo(page, 0.25, ONE.at);
        const colour = async () => paintedAt(page, await onPage(page, { x: ONE.at.x + 190, y: ONE.at.y + 60 }));
        const light = await eventually(colour, (c) => c.endsWith(',255'), (c) => `no card is painted where one is: ${c}`);
        const bare = await paintedAt(page, await onPage(page, BARE));
        expect(bare.endsWith(',0'), `something is painted on the bare board: ${bare}`);
        const dark = await page.evaluate<boolean>(`matchMedia('(prefers-color-scheme: dark)').matches`);
        await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'light' : 'dark' }] });
        try {
          await eventually(colour, (c) => c !== light && c.endsWith(',255'), (c) => `the painted cards kept the other theme’s colour: ${c}`);
        } finally {
          await page.send('Emulation.setEmulatedMedia', { features: [] });
        }
        await eventually(colour, (c) => c === light, (c) => `the colour didn’t come back: ${c}, not ${light}`);

        // Zoomed in: the card itself, where it was painted.
        const was = await onPage(page, ONE.at);
        await zoomTo(page, 0.5, ONE.at);
        await page.waitFor(`!${PAINTED}`, 'elements again');
        const box = await page.evaluate<Point>(`(() => { const r = document.querySelector('[data-board-id="${ONE.id}"]').getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
        expect(Math.hypot(box.x - was.x, box.y - was.y) < 3, `the card is at ${JSON.stringify(box)}, and was painted at ${JSON.stringify(was)}`);

        // A page that can't paint: elements, however slow, never an empty board.
        await showEditor(page);
        await page.evaluate(`(() => { const { getContext } = HTMLCanvasElement.prototype; HTMLCanvasElement.prototype.getContext = () => null; window.e2eAllowPainting = () => void (HTMLCanvasElement.prototype.getContext = getContext); })()`);
        await showWhiteboard(page);
        // Loaded again: the zoom left above has this card in view.
        await page.waitFor(`!!document.querySelector('[data-board-id="${ONE.id}"]')`, 'the large board loaded again');
        await page.click('.zoom-controls button', 'Fit');
        await eventually(() => drawnNodes(page), (n) => n > CARDS, (n) => `${n} cards are drawn on a page that can’t paint`);
        expect(!(await page.evaluate<boolean>(PAINTED)), 'an empty canvas was left over the board');
        await page.evaluate('window.e2eAllowPainting()');
      });
    },
  },
  {
    id: 'F77',
    name: 'whiteboard: on a large board zoomed far out, a painted card is pointed at, selected, dragged (also while zooming out), undone, right-clicked, removed with Delete and opened as any other; a click never takes one off',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page } = target;
      await onLargeBoard(target, async () => {
        await page.click('.zoom-controls button', 'Fit');
        await page.waitFor(PAINTED, 'the painted board');
        await zoomTo(page, 0.15, ONE.at);
        const one = await middleOf(page, ONE.at);
        await hoverSays(page, one, ONE.name, 'a painted card');
        await hoverSays(page, await onPage(page, BARE), null, 'the bare board');

        // Its × is there, a few pixels wide: a click at the card's corner is a click on the card.
        const corner = await onPage(page, { x: ONE.at.x + 197, y: ONE.at.y + 6 });
        await page.clickAt(corner);
        await page.waitFor(`document.querySelector('.inspector-pane .inspected-name')?.textContent.includes(${JSON.stringify(ONE.name)})`, 'the clicked card in the Inspector');
        await sleep(SAVE_MS);
        await hoverSays(page, one, ONE.name, 'a card clicked at its corner');

        // The board moved under a pointer that rests: what it is on now, with no move of the mouse.
        await page.wheel(one, 60);
        await eventually(() => drawnNodes(page), (n) => n === 0 || n === 1, (n) => `${n} elements`);
        await page.waitFor(`!document.elementFromPoint(${one.x}, ${one.y}).closest('.board-node')`, 'the card scrolled away from under the pointer');
        await page.wheel(one, -60);
        await page.waitFor(`document.elementFromPoint(${one.x}, ${one.y}).closest('.board-node')?.dataset.boardId === '${ONE.id}'`, 'the card scrolled back under the pointer');

        // A line, by its dot.
        const dot = await onPage(page, LINK.dot);
        await page.clickAt(dot);
        await page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes(${JSON.stringify(LINK.name)}) || document.querySelector('.inspector-pane input')?.value === ${JSON.stringify(LINK.name)}`, 'the link in the Inspector');

        // A drag: saved, undone, redone.
        const by = { x: 60, y: 40 };
        const k = await zoomOf(page);
        await page.pointerDrag(one, { x: one.x + by.x, y: one.y + by.y });
        const moved = { x: ONE.at.x + by.x / k, y: ONE.at.y + by.y / k };
        await sleep(SAVE_MS);
        await hoverSays(page, { x: one.x + by.x, y: one.y + by.y }, ONE.name, 'the dragged card');
        await hoverSays(page, one, null, 'where the card was');
        await page.press('z', CTRL);
        await hoverSays(page, one, ONE.name, 'the drag undone');
        await page.press('y', CTRL);
        await hoverSays(page, { x: one.x + by.x, y: one.y + by.y }, ONE.name, 'the drag redone');
        await sleep(SAVE_MS);
        await reload(page);
        await page.waitFor(PAINTED, 'the board, zoomed out as it was left');
        await hoverSays(page, await middleOf(page, moved), ONE.name, 'the drag after a reload');

        // Pressed with no move before it, as a finger does: the same drag.
        await bring(page, TWO.at);
        const two = await middleOf(page, TWO.at);
        await page.mouse('mouseMoved', { x: 5, y: 5 }, { button: 'none' });
        await eventually(() => drawnNodes(page), (n) => n === 0, (n) => `${n} cards are still elements`);
        await page.mouse('mousePressed', two);
        for (const step of [10, 25, 40]) await page.mouse('mouseMoved', { x: two.x + step, y: two.y });
        await page.mouse('mouseReleased', { x: two.x + 40, y: two.y });
        await sleep(SAVE_MS);
        await hoverSays(page, { x: two.x + 40, y: two.y }, TWO.name, 'the card pressed without a move');
        await page.press('z', CTRL);
        await hoverSays(page, two, TWO.name, 'that drag undone');

        // The menu of a painted card; then Delete on it, and back.
        await page.mouse('mouseMoved', { x: 5, y: 5 }, { button: 'none' });
        await eventually(() => drawnNodes(page), (n) => n <= 1, (n) => `${n} elements`);
        await page.evaluate('document.activeElement?.blur()');
        for (const type of ['mousePressed', 'mouseReleased'] as const) await page.mouse(type, two, { button: 'right' }); // no move first
        await page.waitFor(MENU_OPEN, 'the menu of a painted card');
        expect((await menuItems(page)).includes('Remove from the board'), 'the menu of a painted card is not a card’s');
        await page.mouse('mouseMoved', { x: 5, y: 5 }, { button: 'none' });
        await sleep(200);
        expect((await page.count(`.board-node.menu-target[data-board-id="${TWO.id}"]`)) === 1, 'the card the menu is for is not outlined once the pointer is off it');
        await page.press('Escape');
        await page.waitFor(MENU_CLOSED, 'the menu closed');
        // Clicked at once, with no element under the pointer yet, and the pointer gone again: the key still finds it.
        await page.evaluate('document.activeElement?.blur()');
        await eventually(() => drawnNodes(page), (n) => n === 0, (n) => `${n} cards are still elements`);
        for (const type of ['mousePressed', 'mouseReleased'] as const) await page.mouse(type, two);
        await page.mouse('mouseMoved', { x: 5, y: 5 }, { button: 'none' });
        await sleep(200);
        await page.press('Delete');
        await hoverSays(page, two, null, 'the card removed by Delete');
        // The pointer rests where the card comes back: it is on the card, with no move of the mouse.
        await sleep(SAVE_MS);
        await page.press('z', CTRL);
        await page.waitFor(`document.elementFromPoint(${two.x}, ${two.y}).closest('.board-node')?.dataset.boardId === '${TWO.id}'`, 'the card back under the resting pointer');

        // The bare board still pans.
        const bare = await onPage(page, BARE);
        await page.pointerDrag(bare, { x: bare.x + 50, y: bare.y + 20 });
        await eventually(() => onPage(page, BARE), (p) => Math.hypot(p.x - bare.x - 50, p.y - bare.y - 20) < 2, (p) => `the board went from ${JSON.stringify(bare)} to ${JSON.stringify(p)}`);

        // Taken hold of as an element, and zoomed out with it in hand until the board is painted.
        await zoomTo(page, 0.5, TWO.at);
        await page.waitFor(`!${PAINTED}`, 'elements');
        // Titles on lines are no text to select: they turned blue under a drag of the board.
        const marked = await page.evaluate<string>(`(() => {
          if (![...document.querySelectorAll('.edge-label')].some((label) => label.innerText.trim())) return 'no title is drawn';
          getSelection().selectAllChildren(document.querySelector('.canvas-world'));
          const text = getSelection().toString().trim();
          getSelection().removeAllRanges();
          return text;
        })()`);
        expect(marked === '', `text on the board can be selected: ${marked.slice(0, 60)}`);
        const held = await middleOf(page, TWO.at);
        await page.mouse('mouseMoved', held, { button: 'none' });
        await page.mouse('mousePressed', held);
        await page.mouse('mouseMoved', { x: held.x + 10, y: held.y });
        await page.evaluate('document.activeElement?.blur()'); // Tab, with the button down
        await page.wheel({ x: held.x + 10, y: held.y }, 500, CTRL);
        await page.waitFor(PAINTED, 'painted, with the card in hand');
        await page.mouse('mouseMoved', { x: held.x + 30, y: held.y });
        await page.mouse('mouseReleased', { x: held.x + 30, y: held.y });
        await sleep(SAVE_MS);
        expect((await drawnNodes(page)) <= 2, `${await drawnNodes(page)} cards are elements`);
        await hoverSays(page, await middleOf(page, TWO.at), null, 'where the card was before the move across the change of drawing');
        await page.press('z', CTRL);
        await hoverSays(page, await middleOf(page, TWO.at), TWO.name, 'the move across the change of drawing, undone');

        // A double-click opens it.
        const again = await middleOf(page, TWO.at);
        await page.clickAt(again, { clickCount: 1 });
        await page.clickAt(again, { clickCount: 2 });
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === ${JSON.stringify(TWO.name)}`, 'the card opened in the editor');
      });
    },
  },
];
