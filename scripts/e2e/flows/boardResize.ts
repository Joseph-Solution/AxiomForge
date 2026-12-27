// A card made larger or smaller by the handle at its corner (F99; docs/architecture/canvas.md#a-cards-size).

import { sleep, type Page } from '../cdp';
import type { Target } from '../targets';
import { WAYS } from './dragCancel';
import { ONE, PAINTED, bring, middleOf, onLargeBoard, paintedAt, zoomTo } from './farBoard';
import { drag, gripOn, redo, toast, undo } from './boardGroup';
import { A, B, C, HUB, at, click, grouped, makeGroup, node, plain, release, select, withOwnCards } from './boardSelect';
import { BOTH, MENU_CLOSED, SAVE_MS, eventually, expect, holdWrites, menuItems, pickItem, reload, rightClickAt, showEditor, showWhiteboard, type Flow } from './helpers';

type Point = { x: number; y: number };
type Box = { x: number; y: number; w: number; h: number };

/** A card with a long name and a long text, which links to itself. */
const LONG = {
  id: 'e2e-f99-long',
  title: 'F99 with a name far too long for the narrowest card there is',
  at: at(-230, 190),
  text: 'one two three four five six seven eight nine ten '.repeat(20),
  loop: true,
};
const handle = (name: string) => `${node(name)} .node-resize`;

/** A card's place and size in the board's own coordinates; all 0 while it isn't drawn. */
const boxOf = (page: Page, name: string) =>
  page.evaluate<Box>(`((s) => ({ x: parseFloat(s?.left ?? 0), y: parseFloat(s?.top ?? 0), w: parseFloat(s?.width ?? 0), h: parseFloat(s?.height ?? 0) }))(document.querySelector(${JSON.stringify(node(name))})?.style)`);
const rectOf = (page: Page, selector: string) =>
  page.evaluate<Box>(`(({ left, top, width, height }) => ({ x: left, y: top, w: width, h: height }))(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
const zoomOf = (page: Page) => page.evaluate<number>(`new DOMMatrix(getComputedStyle(document.querySelector('.canvas-world')).transform).a`);

const isBox = (page: Page, name: string, box: Box, what: string) =>
  eventually(() => boxOf(page, name), (now) => now.x === box.x && now.y === box.y && now.w === box.w && now.h === box.h, (now) => `${what}: ${name} is ${JSON.stringify(now)}, not ${JSON.stringify(box)}`);

/** Puts the pointer on a card: its handle is then shown, and as large on the screen as at any zoom. */
const over = async (page: Page, name: string) => page.mouse('mouseMoved', await gripOn(page, name), { button: 'none' });
/** The middle of a card's handle, which must be what is there. */
async function handleAt(page: Page, name: string): Promise<Point> {
  await over(page, name);
  const r = await rectOf(page, handle(name));
  const spot = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  const hit = await page.evaluate<string>(`((e) => (e?.matches('.node-resize') ? e.closest('.board-node').getAttribute('aria-label') : (e?.className ?? 'nothing')))(document.elementFromPoint(${spot.x}, ${spot.y}))`);
  expect(hit === name, `a press on the handle of ${name} would land on ${String(hit)}`);
  return spot;
}
/** Presses the handle and takes it `by` screen pixels away, the button still down. */
async function takeHandle(page: Page, name: string, by: Point): Promise<Point> {
  const from = await handleAt(page, name);
  await page.mouse('mouseMoved', from, { button: 'none' });
  await page.mouse('mousePressed', from, { buttons: 1 });
  const to = { x: from.x + by.x, y: from.y + by.y };
  await page.mouse('mouseMoved', to, { buttons: 1 });
  return to;
}
/**
 * Changes a card's size by `world` units with its handle, and returns what it is then: that much more or less,
 * within the limits, to a pixel of the screen, its corner where it was.
 */
async function resize(page: Page, name: string, world: Point, what: string): Promise<Box> {
  const [before, k] = [await boxOf(page, name), await zoomOf(page)];
  await release(page, await takeHandle(page, name, { x: world.x * k, y: world.y * k }));
  return sizedBy(page, name, before, world, what);
}
async function sizedBy(page: Page, name: string, before: Box, world: Point, what: string): Promise<Box> {
  const slack = 1.5 / (await zoomOf(page));
  const near = (now: number, from: number, by: number, min: number, max: number) => Number.isInteger(now) && Math.abs(now - Math.min(max, Math.max(min, from + by))) <= slack;
  return eventually(
    () => boxOf(page, name),
    (now) => now.x === before.x && now.y === before.y && near(now.w, before.w, world.x, 120, 600) && near(now.h, before.h, world.y, 44, 480),
    (now) => `${what}: ${name} went from ${JSON.stringify(before)} to ${JSON.stringify(now)}, not by ${JSON.stringify(world)}`,
  );
}

/** What the store has: what the board shows after a reload. */
async function reloaded(page: Page): Promise<void> {
  await reload(page);
  await showWhiteboard(page);
  await page.waitFor(`!!document.querySelector('${node(A)}')`, 'the cards after a reload');
}
/** Runs `check` with writes held back, and lets them go if it fails: the clean-up can't finish while they are held. */
async function whileHeld(page: Page, platform: Target['platform'], check: (letGo: (refuse?: boolean) => Promise<void>) => Promise<void>): Promise<void> {
  await sleep(SAVE_MS); // nothing else is left to write: the next write is the one held
  await check(await holdWrites(page, platform)).catch(async (error: unknown) => {
    await page.evaluate('window.e2eLetGo?.(false)');
    throw error;
  });
}
const inEditor = (page: Page) => page.evaluate<boolean>(`!document.querySelector('.canvas-viewport')`);
/** The menu of a card, asked for with the mouse; what it offers. */
async function menuOf(page: Page, name: string): Promise<string> {
  await rightClickAt(page, await gripOn(page, name));
  return (await menuItems(page)).join(' | ');
}
async function closeMenu(page: Page): Promise<void> {
  await page.press('Escape');
  await page.waitFor(MENU_CLOSED, 'the menu closed by Escape');
}
/** The whole lines of text a card shows, and whether one of them reaches past what the card has room for. */
const linesOf = (page: Page, name: string) =>
  page.evaluate<{ lines: number; fits: boolean; more: boolean; title: number; cut: boolean }>(`(() => {
    const card = document.querySelector(${JSON.stringify(node(name))});
    const title = card.querySelector('.card-title');
    const text = card.querySelector('.card-snippet');
    const room = card.clientHeight - 8;
    return {
      lines: text ? text.offsetHeight / 17 : 0,
      fits: !text || text.offsetTop + text.offsetHeight <= room,
      more: !!text && text.scrollHeight > text.offsetHeight,
      title: title.offsetHeight,
      cut: title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis',
    };
  })()`);

async function handles({ page }: Target): Promise<void> {
  // One on each card, seen when its × is, and none on a hub.
  expect((await page.count(`${node(HUB)} .node-resize`)) === 0, 'a hub has a handle');
  const shown = () => page.evaluate<string>(`[...document.querySelectorAll('${node(C)} .node-resize, ${node(C)} .node-remove')].map((e) => getComputedStyle(e).opacity).join()`);
  await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
  await eventually(shown, (s) => s === '0,0', (s) => `with the pointer away, × and the handle show as ${s}`);
  await page.mouse('mouseMoved', await gripOn(page, C), { button: 'none' });
  await eventually(shown, (s) => s === '1,1', (s) => `over the card, × and the handle show as ${s}`);
  await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
  await page.evaluate(`document.querySelector('${node(C)}').focus()`);
  await eventually(shown, (s) => s === '1,1', (s) => `with the focus on the card, × and the handle show as ${s}`);
  expect((await page.evaluate<string>(`getComputedStyle(document.querySelector('${handle(C)}')).cursor`)) === 'nwse-resize', 'the handle has not the cursor of a resize');

  // A press with no drag does nothing: no selection, and a double-click opens nothing.
  await select(page, A);
  const spot = await handleAt(page, C);
  await page.clickAt(spot);
  await sleep(150);
  await page.clickAt(spot, { clickCount: 2 });
  await sleep(300);
  expect(!(await inEditor(page)), 'a double-click on the handle opened the card');
  await plain(page, A, 'two presses on the handle of another card');
}

async function sizes({ page }: Target): Promise<void> {
  const start = await boxOf(page, C);
  // Text selected elsewhere on the page doesn't take the drag.
  await page.evaluate(`getSelection().selectAllChildren(document.querySelector('.canvas-hint'))`);
  const larger = await resize(page, C, { x: 60, y: 40 }, 'a drag outward');
  await undo(page);
  await isBox(page, C, start, 'Ctrl+Z after a resize');
  await toast(page, `Undone: Resized “${C}”`);
  await redo(page);
  await isBox(page, C, larger, 'the redo of a resize');
  await reloaded(page);
  await isBox(page, C, larger, 'the larger card, after a reload');
  const again = await resize(page, C, { x: 10, y: 10 }, 'another, to be a step after the reload');
  const smaller = await resize(page, C, { x: -100, y: -60 }, 'a drag inward');

  // Back where it was, the drag writes nothing: Ctrl+Z undoes the resize before it.
  const k = await zoomOf(page);
  const out = await takeHandle(page, C, { x: 30 * k, y: 30 * k });
  await eventually(() => boxOf(page, C), (now) => now.w > smaller.w, () => 'the size does not follow the pointer');
  const back = { x: out.x - 30 * k, y: out.y - 30 * k };
  await page.mouse('mouseMoved', back, { buttons: 1 });
  await release(page, back);
  await undo(page);
  await isBox(page, C, again, 'Ctrl+Z after a drag that ended where it began');
  await redo(page);
  await isBox(page, C, smaller, 'and its redo');

  // While it is dragged, the hub that stands between its members follows, and so does a link's label.
  const lines = () => page.evaluate<string>(`[document.querySelector('${node(HUB)}').style.cssText, ...[...document.querySelectorAll('.edge-label')].map((e) => e.style.cssText)].join(' | ')`);
  const before = await lines();
  const hubBefore = await boxOf(page, HUB);
  const to = await takeHandle(page, C, { x: 90 * k, y: 60 * k });
  await eventually(lines, (now) => now !== before, () => 'the lines did not follow the size during the drag');
  expect((await boxOf(page, HUB)).y > hubBefore.y, 'the automatic hub did not follow the size during the drag');
  // And nothing is written until the release: a reload now has the card as it was.
  await reloaded(page);
  await isBox(page, C, smaller, 'a reload in the middle of a drag of the handle');
  await release(page, to);
}

async function limits({ page }: Target): Promise<void> {
  await zoomTo(page, 0.35, at(0, 0));
  const start = await boxOf(page, C);
  const most = await resize(page, C, { x: 800, y: 700 }, 'a drag far outward');
  expect(most.w === 600 && most.h === 480, `the largest card is ${most.w} x ${most.h}`);
  // Further out from the limit changes nothing, and is no step.
  await resize(page, C, { x: 50, y: 50 }, 'a drag past the largest');
  await undo(page);
  await isBox(page, C, start, 'Ctrl+Z after a drag that changed nothing at the limit');
  await redo(page);
  await isBox(page, C, most, 'and its redo');
  const least = await resize(page, C, { x: -900, y: -900 }, 'a drag far inward');
  expect(least.w === 120 && least.h === 44, `the smallest card is ${least.w} x ${least.h}`);
  // The handle and × of the smallest card are both there to be pressed, apart from each other.
  await over(page, C);
  const [cross, grip] = [await rectOf(page, `${node(C)} .node-remove`), await rectOf(page, handle(C))];
  expect(cross.y + cross.h <= grip.y, `× and the handle overlap: ${JSON.stringify([cross, grip])}`);
  await undo(page);
  await isBox(page, C, most, 'the undo of the smallest');
  await undo(page);
  await isBox(page, C, start, 'the undo of the largest');
  await page.click('.zoom-level');
  await zoomTo(page, 0.69, at(0, 0));
}

async function calledOff({ page }: Target): Promise<void> {
  const before = await boxOf(page, C);
  await resize(page, C, { x: 20, y: 20 }, 'the step before the drags that are called off');
  const start = await boxOf(page, C);
  const ways: typeof WAYS = {
    ...WAYS,
    'another change to the board': (p) => p.evaluate(`document.querySelector('[aria-label="Remove ${B} from the board"]').click()`),
  };
  for (const [how, way] of Object.entries(ways)) {
    const to = await takeHandle(page, C, { x: 30, y: 25 });
    await eventually(() => boxOf(page, C), (now) => now.w > start.w, () => `before ${how}: the card did not grow`);
    await way(page, to, handle(C));
    // Moving on with the button down does nothing. (The browser tells of a lost capture only with a move.)
    await page.mouse('mouseMoved', { x: to.x + 20, y: to.y }, { buttons: how === 'a release that never came' ? 0 : 1 });
    await isBox(page, C, start, how);
    await release(page, to);
    await sleep(150);
    await isBox(page, C, start, `the release after ${how}`);
  }
  await undo(page); // of the removal that the last way asked for
  await page.waitFor(`!!document.querySelector('${node(B)}')`, 'the card put back');
  await undo(page);
  await isBox(page, C, before, 'Ctrl+Z after called off drags undoes the resize before them');
  await redo(page);
  await isBox(page, C, start, 'and its redo');
  await reloaded(page);
  await isBox(page, C, start, 'called off drags, after a reload');
}

async function saving({ page, platform }: Target): Promise<void> {
  // A write that fails puts the size back, shows the error and leaves no step.
  const first = await boxOf(page, C);
  const grown = await resize(page, C, { x: 30, y: 20 }, 'the resize before the one that fails');
  await whileHeld(page, platform, async (letGo) => {
    await resize(page, C, { x: 40, y: 30 }, 'while the resize is saved');
    await letGo(true);
  });
  await page.waitFor(`!!document.querySelector('.toast-error')`, 'the failed resize reported');
  await isBox(page, C, grown, 'a resize that failed');
  await page.click('.toast-error button', 'Dismiss');
  await undo(page);
  await isBox(page, C, first, 'Ctrl+Z after a failed resize');
  await redo(page);
  await isBox(page, C, grown, 'and its redo');

  // A reload while the resize is being saved: it is saved at the next start.
  let unsaved = await boxOf(page, C);
  await whileHeld(page, platform, async () => {
    unsaved = await resize(page, C, { x: -40, y: -20 }, 'before the reload');
    await reloaded(page);
  });
  await isBox(page, C, unsaved, 'a resize still being saved at a reload');

  // A resize, then a move of the same card before the first is saved or loaded: both stand. And the other way round.
  for (const order of ['resize first', 'move first']) {
    const from = await boxOf(page, C);
    let both = from;
    await whileHeld(page, platform, async (letGo) => {
      if (order === 'resize first') await resize(page, C, { x: 30, y: 20 }, order);
      await drag(page, C, { x: 0, y: 20 });
      await eventually(() => boxOf(page, C), (now) => now.y > from.y, () => `${order}: the card did not move`);
      if (order === 'move first') await resize(page, C, { x: -30, y: -20 }, order);
      both = await boxOf(page, C);
      expect(both.y > from.y && both.w !== from.w, `${order}: the move or the resize is not shown: ${JSON.stringify([from, both])}`);
      await letGo();
    });
    await isBox(page, C, both, `${order}, saved`);
    await reloaded(page);
    await isBox(page, C, both, `${order}, after a reload`);
  }
}

async function defaultSize({ page }: Target): Promise<void> {
  const own = await resize(page, B, { x: -40, y: 20 }, 'a size of its own');
  const offered = await menuOf(page, B);
  expect(offered.includes('| Default size |'), `the menu of a card with a size of its own offers ${offered}`);
  await pickItem(page, 'Default size');
  const plainBox = { ...own, w: 200, h: 76 };
  await isBox(page, B, plainBox, 'Default size');
  const without = await menuOf(page, B);
  expect(!without.includes('Default size'), `the menu of a card of the default size offers ${without}`);
  await closeMenu(page);
  await undo(page);
  await isBox(page, B, own, 'Ctrl+Z after Default size');
  await redo(page);
  await isBox(page, B, plainBox, 'and its redo');
  await reloaded(page);
  await isBox(page, B, plainBox, 'Default size, after a reload');
  await resize(page, B, { x: own.w - 200, y: own.h - 76 }, 'a size of its own again');
  const again = await boxOf(page, B);

  // Taken off and brought back by Undo, a card has its size.
  await page.click(`${node(B)} .node-remove`);
  await page.waitFor(`!document.querySelector('${node(B)}')`, 'the card taken off');
  await undo(page);
  await isBox(page, B, again, 'a removal and its undo');

  // The handle of a card of the group is for that card alone, and the group stays.
  await makeGroup(page);
  const [other, held] = [await boxOf(page, A), await boxOf(page, B)];
  await resize(page, B, { x: -30, y: -20 }, 'the handle of a card of the group');
  await isBox(page, A, other, 'the other card of the group');
  await grouped(page, [A, B], 'after a resize in the group');
  const groupItems = await menuOf(page, A);
  expect(groupItems === 'Remove 2 from the board | Clear selection', `the menu of the group offers ${groupItems}`);
  await closeMenu(page);
  await undo(page);
  await isBox(page, B, held, 'the undo of a resize in the group');
  await click(page, C);
}

async function text({ page }: Target): Promise<void> {
  const check = async (lines: number, what: string) => {
    const now = await linesOf(page, LONG.title);
    expect(now.lines === lines && now.fits && now.title === 20, `${what}: ${JSON.stringify(now)}, not ${lines} whole lines`);
    expect(lines === 0 || now.more, `${what}: the text is not longer than the card`);
  };
  await check(2, 'at the default height');
  // The handle of a card with a link to itself is free of the loop.
  await handleAt(page, LONG.title);
  await resize(page, LONG.title, { x: 0, y: -200 }, 'as low as it goes');
  await check(0, 'the title alone');
  await resize(page, LONG.title, { x: -200, y: 116 }, 'higher');
  await check(7, '160 high');
  expect((await linesOf(page, LONG.title)).cut, 'the long title is not cut with an ellipsis');
}

/** With a larger text size the lines on a card are higher, and fewer of them fit: none is cut. */
async function largerText({ page }: Target): Promise<void> {
  const reopen = async (size: string) => {
    await page.evaluate(`document.documentElement.style.fontSize = '${size}'`);
    await showEditor(page);
    await showWhiteboard(page);
    await page.waitFor(`!!document.querySelector('${node(LONG.title)}')`, 'the board opened again');
  };
  await reopen('26px');
  const now = await page.evaluate<{ high: boolean; lines: number; inside: boolean }>(`(() => {
    const card = document.querySelector(${JSON.stringify(node(LONG.title))});
    const [title, text] = ['.card-title', '.card-snippet'].map((part) => card.querySelector(part));
    const line = (e) => parseFloat(getComputedStyle(e).lineHeight);
    return {
      high: [title, text].every((e) => line(e) >= 1.2 * parseFloat(getComputedStyle(e).fontSize)),
      lines: text.offsetHeight / line(text),
      inside: text.offsetTop + text.offsetHeight <= card.clientHeight - 8,
    };
  })()`);
  expect(now.high && now.inside && Math.abs(now.lines - 3) < 0.05, `with text of 26 px: ${JSON.stringify(now)}`);
  await reopen('');
}

/** A finger's tap leaves the focus on the card, which shows the handle for the finger to drag. */
async function touched({ page }: Target): Promise<void> {
  const touch = (type: string, at?: Point) => page.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
  const swipe = async (from: Point, by?: Point) => {
    await touch('touchStart', from);
    if (by) await touch('touchMove', { x: from.x + by.x, y: from.y + by.y });
    await touch('touchEnd');
    await sleep(150);
  };
  await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
  await page.evaluate('document.activeElement.blur()');
  const [start, k] = [await boxOf(page, C), await zoomOf(page)];
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  try {
    // After a drag by a finger the browser makes no mouse events of the next tap, which would focus the card.
    await swipe(await gripOn(page, C), { x: -30, y: -20 });
    const before = await boxOf(page, C);
    await swipe(await gripOn(page, C));
    const r = await rectOf(page, handle(C));
    await swipe({ x: r.x + r.w / 2, y: r.y + r.h / 2 }, { x: 40 * k, y: 30 * k });
    await sizedBy(page, C, before, { x: 40, y: 30 }, 'a tap, then a drag of the handle by a finger');
  } finally {
    await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }
  await undo(page);
  await undo(page); // of the drag of the card
  await isBox(page, C, start, 'and their undo');
}

/** A zoom with a card or its handle held leaves the drag going: the release writes what is shown, and a move after it keeps the card, or its corner, under the pointer as at the press. */
async function zoomHeld({ page }: Target): Promise<void> {
  /** How far the pointer is from the card's corner that the drag holds, on the board. */
  const holding = async (held: string, pointer: Point) => {
    const [r, k] = [await rectOf(page, node(C)), await zoomOf(page)];
    const corner = held === 'handle' ? { x: r.x + r.w, y: r.y + r.h } : r;
    return { x: (pointer.x - corner.x) / k, y: (pointer.y - corner.y) / k };
  };
  for (const [held, further, way] of [['handle', false, 1], ['handle', true, -1], ['card', false, 1], ['card', true, -1]] as const) {
    const what = `a zoom with the ${held} held${further ? ', then a move' : ''}`;
    const before = await boxOf(page, C);
    const from = held === 'handle' ? await handleAt(page, C) : await gripOn(page, C);
    await page.mouse('mouseMoved', from, { button: 'none' });
    const atPress = await holding(held, from);
    await page.mouse('mousePressed', from, { buttons: 1 });
    let to = { x: from.x + 30 * way, y: from.y + 25 * way };
    await page.mouse('mouseMoved', to, { buttons: 1 });
    await eventually(() => boxOf(page, C), (now) => JSON.stringify(now) !== JSON.stringify(before), () => `${what}: it was not taken`);
    let shown = await boxOf(page, C);
    const k = await zoomOf(page);
    // Around a point away from the pointer, which stays where it is: another point of the board is under it then.
    await page.evaluate(`document.querySelector('.canvas-viewport').dispatchEvent(new WheelEvent('wheel', { clientX: ${to.x + 150}, clientY: ${to.y + 100}, deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }))`);
    await eventually(() => zoomOf(page), (now) => now > k, () => `${what}: no zoom`);
    await isBox(page, C, shown, what);
    if (further) {
      to = { x: to.x + 20, y: to.y + 15 };
      await page.mouse('mouseMoved', to, { buttons: 1 });
      const slack = 1.5 / (await zoomOf(page));
      await eventually(() => holding(held, to), (now) => Math.abs(now.x - atPress.x) <= slack && Math.abs(now.y - atPress.y) <= slack, (now) => `${what}: the pointer holds it at ${JSON.stringify(now)}, not ${JSON.stringify(atPress)}`);
      shown = await boxOf(page, C);
    }
    await release(page, to);
    await sleep(SAVE_MS);
    // A drop puts the card on a whole number: within half of one of what was shown (which a style gives in six digits).
    const dropped = (now: number, was: number) => Math.abs(now - was) <= 0.51;
    shown = await eventually(
      () => boxOf(page, C),
      (now) => dropped(now.x, shown.x) && dropped(now.y, shown.y) && now.w === shown.w && now.h === shown.h,
      (now) => `${C} is ${JSON.stringify(now)} after the release after ${what}, not ${JSON.stringify(shown)}`,
    );
    // Read from the store again, with the history kept for the undo.
    await showEditor(page);
    await showWhiteboard(page);
    await isBox(page, C, shown, `${what}, read again`);
    await page.click('.zoom-level');
    await bring(page, at(0, 0));
    await zoomTo(page, 0.69, at(0, 0));
    await undo(page);
    await isBox(page, C, before, `the undo after ${what}`);
  }
}

async function zoomed({ page }: Target): Promise<void> {
  for (const k of [0.25, 2]) {
    await page.click('.zoom-level');
    await bring(page, k === 2 ? at(60, 150) : at(0, 0));
    await zoomTo(page, k, k === 2 ? at(60, 150) : at(0, 0));
    await over(page, C);
    const [card, grip] = [await rectOf(page, node(C)), await rectOf(page, handle(C))];
    expect(Math.abs(grip.w - 18) < 1 && Math.abs(grip.h - 18) < 1, `at ${k} the handle is ${grip.w} x ${grip.h} on the screen`);
    const covered = (card.x + card.w - grip.x) * (card.y + card.h - grip.y);
    expect(covered < card.w * card.h * 0.1, `at ${k} the handle covers ${covered} px² of a card of ${card.w} x ${card.h}`);
    const before = await boxOf(page, C);
    await resize(page, C, { x: 40, y: 30 }, `the handle at ${k}`);
    await undo(page);
    await isBox(page, C, before, `the undo at ${k}`);
  }
  await page.click('.zoom-level');
}

/** A painted board has no handle, and paints and points at a card in its own size. */
async function painted({ page }: Target): Promise<void> {
  await bring(page, { x: ONE.at.x + 200, y: ONE.at.y + 76 }); // the handle in the middle, on a narrow window too
  const start = await boxOf(page, ONE.name);
  const larger = await resize(page, ONE.name, { x: 150, y: 100 }, 'on a large board');
  await page.click('.zoom-controls button', 'Fit');
  await page.waitFor(PAINTED, 'a painted board');
  await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
  await page.evaluate('document.activeElement.blur()');
  /** Past the default size, inside the new one. */
  const past = () => middleOf(page, { x: ONE.at.x + 190, y: ONE.at.y + 100 });
  await eventually(async () => paintedAt(page, await past()), (c) => !c.endsWith(',0'), (c) => `a card of ${larger.w} x ${larger.h} is not painted past the default size: ${c}`);
  await page.mouse('mouseMoved', await past(), { button: 'none' });
  await page.waitFor(`!!document.querySelector('${node(ONE.name)}')`, 'the card under the pointer, past its default size');
  expect((await page.evaluate<string>(`getComputedStyle(document.querySelector('${handle(ONE.name)}')).display`)) === 'none', 'a card of a painted board has a handle');
  // Its outline there is as wide on the screen at any zoom: the card is told the zoom.
  const outline = (await page.evaluate<number>(`parseFloat(getComputedStyle(document.querySelector('${node(ONE.name)}')).outlineWidth)`)) * (await zoomOf(page));
  expect(Math.abs(outline - 2) < 0.5, `the outline of a card of a painted board is ${outline} px on the screen`);
  await undo(page);
  await eventually(async () => paintedAt(page, await past()), (c) => c.endsWith(',0'), (c) => `the undo left the card painted large: ${c}`);
  expect(start.w === 200, 'the card did not start at the default size');
}

export const boardResizeFlows: Flow[] = [
  {
    id: 'F99',
    name: 'whiteboard: a card is made larger or smaller by its handle, in one write and one undo step, and a resize called off or a failed write changes nothing',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      await withOwnCards(
        target,
        async () => {
          for (const part of [handles, sizes, limits, calledOff, saving, defaultSize, text, largerText, touched, zoomHeld, zoomed]) {
            await part(target).catch((error: unknown) => {
              throw new Error(`${part.name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
            });
          }
        },
        [LONG],
      );
      await onLargeBoard(target, () => painted(target));
    },
  },
];
