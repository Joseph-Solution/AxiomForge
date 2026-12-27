// What a gesture does to the group of cards on the whiteboard: a drag moves them together (F97;
// docs/architecture/canvas.md#selecting-several).

import { CTRL, SHIFT, sleep, type Page } from '../cdp';
import type { Target } from '../targets';
import { PAINTED, middleOf, onLargeBoard, paintedAt } from './farBoard';
import { WAYS } from './dragCancel';
import { A, B, C, HUB, bareAt, click, grouped, makeGroup, node, plain, release, tool, withOwnCards } from './boardSelect';
import { BOTH, SAVE_MS, eventually, expect, holdWrites, reload, showWhiteboard, type Flow } from './helpers';

type Point = { x: number; y: number };
type Places = Record<string, Point>;

/** Where cards are in the board's own coordinates, which a pan doesn't change. */
export const placesOf = (page: Page, names: string[]) =>
  page.evaluate<Places>(`Object.fromEntries(${JSON.stringify(names)}.map((name) => {
    const e = document.querySelector('.board-node[aria-label="' + name + '"]');
    return [name, e ? { x: parseFloat(e.style.left), y: parseFloat(e.style.top) } : null];
  }))`);
const CARDS = [A, B, C];

/** How far each card is from where `from` has it, on the board; to the pixel: an automatic hub is placed at a whole one. */
const shifts = (from: Places, to: Places) => Object.keys(from).map((name) => !to[name] ? `${name} gone` : `${Math.round(to[name].x - from[name].x)},${Math.round(to[name].y - from[name].y)}`);

/** Each of `moved` has gone by the same amount from `from`, and the rest of the three cards stayed. */
export async function movedTogether(page: Page, from: Places, moved: string[], what: string): Promise<Places> {
  return eventually(
    () => placesOf(page, Object.keys(from)),
    (now) => {
      const by = shifts(from, now);
      const names = Object.keys(from);
      const first = by[names.indexOf(moved[0])];
      return first !== '0,0' && names.every((name, i) => by[i] === (moved.includes(name) ? first : '0,0'));
    },
    (now) => `${what}: not ${moved.join(' and ')} moved alike: ${shifts(from, now).join(' | ')}`,
  );
}
export const allAt = (page: Page, places: Places, what: string) =>
  eventually(() => placesOf(page, Object.keys(places)), (now) => shifts(places, now).every((s) => s === '0,0'), (now) => `${what}: cards are off by ${shifts(places, now).join(' | ')}`);

/** The middle of a card's title line, which must be what is there. */
export async function gripOn(page: Page, name: string): Promise<Point> {
  const at = await page.evaluate<Point>(`(() => { const r = document.querySelector('${node(name)}').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 12 }; })()`);
  const hit = await page.evaluate<string | null>(`document.elementFromPoint(${at.x}, ${at.y})?.closest('.board-node')?.getAttribute('aria-label') ?? null`);
  expect(hit === name, `a press for ${name} would land on ${hit ?? 'something else'}`);
  return at;
}

/** Presses on a card and takes it `by` away, the button still down. */
export async function take(page: Page, name: string, by: Point): Promise<Point> {
  const from = await gripOn(page, name);
  await page.mouse('mouseMoved', from, { button: 'none' });
  await page.mouse('mousePressed', from, { buttons: 1 });
  const to = { x: from.x + by.x, y: from.y + by.y };
  await page.mouse('mouseMoved', to, { buttons: 1 });
  return to;
}
export const drag = async (page: Page, name: string, by: Point) => release(page, await take(page, name, by));

export const toast = (page: Page, text: string) =>
  page.waitFor(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes(${JSON.stringify(text)}))`, `the message “${text}”`);
export const undo = (page: Page) => page.press('z', CTRL);
export const redo = (page: Page) => page.press('z', CTRL | SHIFT);
/** What the store has: what the board shows after a reload. */
async function reloaded(page: Page): Promise<void> {
  await reload(page);
  await showWhiteboard(page);
  await page.waitFor(`!!document.querySelector('${node(A)}')`, 'the cards after a reload');
}

async function moving({ page, platform }: Target): Promise<void> {
  const start = await placesOf(page, [...CARDS, HUB]);
  const cards = (all: Places) => Object.fromEntries(CARDS.map((name) => [name, all[name]]));

  // A drag on a card of the group moves the group; the automatic hub outside it follows its members.
  await makeGroup(page);
  await drag(page, B, { x: 14, y: 35 });
  const moved = await movedTogether(page, cards(start), [A, B], 'a drag on a card of the group');
  await grouped(page, [A, B], 'after the drag');
  expect(shifts({ [HUB]: start[HUB] }, await placesOf(page, [HUB]))[0] !== '0,0', 'the automatic hub did not follow its members');
  await sleep(SAVE_MS);
  await reloaded(page);
  await allAt(page, moved, 'the move, after a reload');

  // Another card moves alone, and the group stays.
  await makeGroup(page);
  await drag(page, C, { x: -20, y: -15 });
  const afterC = await movedTogether(page, moved, [C], 'a drag on a card outside the group');
  await grouped(page, [A, B], 'after the drag of another card');
  await sleep(SAVE_MS);
  await undo(page);
  await allAt(page, moved, 'Ctrl+Z after the drag of another card');
  expect(!!afterC, 'unreachable');

  // One write, one step: Ctrl+Z brings both back, and Ctrl+Shift+Z moves both.
  await drag(page, A, { x: 25, y: -10 });
  const again = await movedTogether(page, moved, [A, B], 'a second drag of the group');
  await sleep(SAVE_MS);
  await undo(page);
  await allAt(page, moved, 'one Ctrl+Z after a group move');
  await toast(page, 'Undone: Moved 2 cards');
  await redo(page);
  await allAt(page, again, 'the redo of a group move');
  await sleep(SAVE_MS);

  // Called off in each way: all cards are back, and the release writes nothing.
  for (const [how, way] of Object.entries(WAYS)) {
    await makeGroup(page);
    const to = await take(page, A, { x: 20, y: 25 });
    await movedTogether(page, again, [A, B], `before ${how}`);
    await way(page, to, node(A));
    await allAt(page, again, how);
    await page.mouse('mouseMoved', { x: to.x + 20, y: to.y }, { buttons: how === 'a release that never came' ? 0 : 1 });
    await release(page, to);
    await sleep(150);
    await allAt(page, again, `the release after ${how}`);
    await grouped(page, [A, B], how);
  }
  await sleep(SAVE_MS);
  await reloaded(page);
  await allAt(page, again, 'called off drags, after a reload');

  // A card that leaves the board between the press and the release: nothing of the group moves.
  await makeGroup(page);
  const held = await take(page, A, { x: 20, y: 25 });
  await page.evaluate(`document.querySelector('[aria-label="Remove ${B} from the board"]').click()`);
  await page.waitFor(`!document.querySelector('${node(B)}')`, 'the card taken off mid-drag');
  await allAt(page, { [A]: again[A] }, 'a change to the board calls the drag off');
  await release(page, held);
  await sleep(SAVE_MS);
  await allAt(page, { [A]: again[A] }, 'the release after a card of the group was taken off');
  await undo(page); // of the removal: a move would be the step to undo, had one been made
  await allAt(page, cards(again), 'Ctrl+Z puts the card back, where it was');

  // A write that fails puts all of them back, shows the error and leaves no step: Ctrl+Z undoes the one before it.
  await makeGroup(page);
  await drag(page, A, { x: -15, y: 10 });
  const before = await movedTogether(page, cards(again), [A, B], 'the move before the one that fails');
  await sleep(SAVE_MS);
  await makeGroup(page);
  await sleep(SAVE_MS);
  let letGo = await holdWrites(page, platform);
  await drag(page, A, { x: 20, y: 25 });
  await movedTogether(page, before, [A, B], 'while the move is saved');
  await letGo(true);
  await page.waitFor(`!!document.querySelector('.toast-error')`, 'the failed move reported');
  await allAt(page, before, 'a move that failed');
  await page.click('.toast-error button', 'Dismiss'); // the long message can cover a card on a small window
  await sleep(SAVE_MS);
  await undo(page);
  await allAt(page, cards(again), 'Ctrl+Z after a failed move');
  await redo(page);
  await allAt(page, before, 'and its redo');
  await sleep(SAVE_MS);

  // A second move before the first is saved or loaded adds to it.
  await makeGroup(page);
  letGo = await holdWrites(page, platform);
  await drag(page, A, { x: 0, y: 20 });
  const once = await movedTogether(page, before, [A, B], 'the first of two moves');
  await drag(page, B, { x: 20, y: 0 });
  const twice = await movedTogether(page, once, [A, B], 'the second of two moves');
  await letGo();
  await sleep(SAVE_MS);
  await reloaded(page);
  await allAt(page, twice, 'two moves, after a reload');

  // A reload while the move is being saved: it is saved whole at the next start.
  await makeGroup(page);
  letGo = await holdWrites(page, platform);
  await drag(page, A, { x: -20, y: -20 });
  const unsaved = await movedTogether(page, twice, [A, B], 'before the reload');
  await reloaded(page);
  await allAt(page, unsaved, 'a move still being saved at a reload');

  // An automatic hub in the group moves like the rest and is then placed.
  await makeGroup(page);
  await click(page, HUB, CTRL);
  await grouped(page, [A, B, HUB], 'the hub in the group');
  const withHub = await placesOf(page, [...CARDS, HUB]);
  await drag(page, A, { x: 15, y: 20 });
  const carried = await movedTogether(page, withHub, [A, B, HUB], 'a drag of a group with an automatic hub');
  await sleep(SAVE_MS);
  await reloaded(page);
  await allAt(page, carried, 'the hub, placed, after a reload');
  // Placed now, it stays when a member moves; undone, it is automatic again and follows.
  await drag(page, C, { x: 30, y: 0 });
  expect(shifts({ [HUB]: carried[HUB] }, await placesOf(page, [HUB]))[0] === '0,0', 'the hub was not placed by the move');
  await sleep(SAVE_MS);
  await undo(page);
  await allAt(page, carried, 'the undo of the move of C');
  await sleep(SAVE_MS);

  // A click with no drag on a card of the group is an ordinary selection.
  await makeGroup(page);
  await click(page, B);
  await plain(page, B, 'a click on a card of the group');

  // And at once: a drag right after the click moves that card alone, though the click may not be read yet.
  await makeGroup(page);
  const last = await placesOf(page, CARDS);
  letGo = await holdWrites(page, platform);
  try {
    await click(page, A);
    await drag(page, A, { x: 0, y: 20 });
    await movedTogether(page, last, [A], 'a drag right after a click on a card of the group');
  } finally {
    await letGo(); // held still, the failure would be hidden by the clean-up that can't finish
  }
}

/** On a painted board a moved card is paint again, saved or not: only the one in hand is an element. */
async function movingPainted({ page, platform }: Target): Promise<void> {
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
  const count = await eventually(
    () => page.evaluate<number>(`parseInt(document.querySelector('.inspector-pane [role="status"]').textContent) || 0`),
    (n) => n >= 27,
    (n) => `a box over 27 painted cards selected ${n}`,
  );
  const away = async () => {
    await page.mouse('mouseMoved', { x: 2, y: 2 }, { button: 'none' });
    await page.evaluate('document.activeElement.blur()');
    await sleep(200);
    return { nodes: await page.count('.board-node'), all: await page.count('.canvas-viewport *') };
  };
  const before = await away();
  expect(before.nodes === 0, `${before.nodes} elements for cards with nothing in hand`);
  const side = () => middleOf(page, { x: grid(0).x - 100, y: grid(0).y }).then((at) => paintedAt(page, at));
  const painted = await side();

  // Pressed with no move before it, as by a finger: the card is made an element first, and takes the group with it.
  const card = await middleOf(page, grid(17));
  await page.mouse('mousePressed', card, { buttons: 1 });
  await page.mouse('mouseMoved', { x: card.x + 30, y: card.y + 45 }, { buttons: 1 });
  const during = await page.count('.board-node');
  expect(during === 1, `${during} elements for cards while ${count} are dragged`);
  expect((await side()) !== painted, 'the other cards of the group did not move in the painting');
  const letGo = await holdWrites(page, platform);
  await release(page, { x: card.x + 30, y: card.y + 45 });
  const saving = await away();
  expect(saving.nodes === 0 && saving.all === before.all, `${count} moved cards being saved: ${JSON.stringify(saving)}, not ${JSON.stringify(before)}`);
  expect((await side()) !== painted, 'the moved cards are not painted where they were put');
  await letGo();
  await sleep(SAVE_MS * 2);
  const saved = await away();
  expect(saved.all === before.all, `${count} moved cards, saved: ${JSON.stringify(saved)}, not ${JSON.stringify(before)}`);
  await undo(page);
  await toast(page, `Undone: Moved ${count} cards`);
  await eventually(side, (now) => now === painted, () => 'the undo did not paint the cards back');
  await page.click(tool('Move view'));
}

export const boardGroupFlows: Flow[] = [
  {
    id: 'F97',
    name: 'whiteboard: a drag on a selected card moves every selected card, in one write and one undo step, and a drag called off or a failed write moves none',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      await withOwnCards(target, () => moving(target));
      await onLargeBoard(target, () => movingPainted(target));
    },
  },
];
