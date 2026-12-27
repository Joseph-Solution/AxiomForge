// A drag on the whiteboard can be called off (F93; docs/architecture/canvas.md#calling-a-drag-off).

import { CTRL, SHIFT, sleep, type Page } from '../cdp';
import { ONE, PAINTED, hoverSays, middleOf, onLargeBoard, zoomTo } from './farBoard';
import { BOTH, FOLDER_ROW, MENU_CLOSED, MENU_OPEN, SAVE_MS,cardExpr, dropOnBoard, eventually, expect, holdOf, newNote, reload, showWhiteboard, type Flow } from './helpers';
import { failNextMove } from './whiteboardCore';

type Point = { x: number; y: number };
/** What calls off a drag of the node `node` (a selector), the pointer being `at`. */
type Way = (page: Page, at: Point, node: string) => Promise<unknown>;

const NAME = 'F93 Card';
const CARD = `.board-node[aria-label="${NAME}"]`;

export const WAYS: Record<string, Way> = {
  Escape: (page) => page.press('Escape'),
  'Ctrl+Z': (page) => page.press('z', CTRL),
  'the right button': async (page, at) => {
    await page.mouse('mousePressed', at, { button: 'right', buttons: 3 });
    await page.mouse('mouseReleased', at, { button: 'right', buttons: 1 });
    expect(await page.evaluate<boolean>(MENU_CLOSED), 'a menu opened');
  },
  // The browser's own loss of the capture, told with the next move.
  'a lost capture': (page, _, node) => page.evaluate(`document.querySelector(${JSON.stringify(node)}).releasePointerCapture(1)`),
  // As the browser says it: the runner can't take a window's focus.
  'the window losing the focus': (page) => page.evaluate(`window.dispatchEvent(new Event('blur'))`),
  'a release that never came': (page, at) => page.mouse('mouseMoved', at, { button: 'none', buttons: 0 }),
};

/** Where the card is in the board's own coordinates, which a pan doesn't change. */
const placeOf = (page: Page) =>
  page.evaluate<string>(`(() => {
    const n = document.querySelector(${JSON.stringify(CARD)});
    return n ? n.style.left + ' ' + n.style.top : '';
  })()`);

const isAt = (page: Page, place: string, what: string) => eventually(() => placeOf(page), (now) => now === place, (now) => `${what}: the card is at "${now}", not "${place}"`);

/** Presses at `from` and takes what is there `by` away, the button still down. */
async function take(page: Page, from: Point, by: Point): Promise<Point> {
  await page.mouse('mouseMoved', from, { button: 'none' });
  await page.mouse('mousePressed', from, { buttons: 1 });
  const at = { x: from.x + by.x, y: from.y + by.y };
  await page.mouse('mouseMoved', at, { buttons: 1 });
  return at;
}

async function drag(page: Page, from: Point, by: Point): Promise<void> {
  await page.mouse('mouseReleased', await take(page, from, by), { buttons: 0 });
}

const grip = async (page: Page) => (await holdOf(page, NAME)).grip;

/** Saves, or refuses, the move held back by failNextMove, and waits for what follows. */
async function settle(page: Page, fails: boolean): Promise<void> {
  await page.evaluate(fails ? 'window.e2eFail()' : 'window.e2eSave()');
  if (fails) await page.waitFor(`!!document.querySelector('.toast-error')`, 'the failed move reported');
  await sleep(SAVE_MS);
}

export const dragCancelFlows: Flow[] = [
  {
    id: 'F93',
    name: 'whiteboard: Escape, Ctrl+Z or a lost pointer calls off a drag: the card is back where it was, a move still being saved keeps showing, and nothing is written or undone',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page, platform } = target;
      await newNote(page, NAME);
      await showWhiteboard(page);
      await dropOnBoard(page, NAME, { x: -150, y: -100 });
      await page.waitFor(await cardExpr(NAME), 'the dropped card');
      await sleep(SAVE_MS);

      let stored = await placeOf(page);
      let side = 1;
      /** A drag called off `way`: back to where it was at once, and no further with the button still down. */
      const callOff = async (how: string, way: Way, kept: string) => {
        const at = await take(page, await grip(page), { x: 30, y: 40 });
        expect((await placeOf(page)) !== kept, `${how}: the card did not follow the drag`);
        await way(page, at, CARD);
        const on = { x: at.x + 8, y: at.y + 6 };
        await page.mouse('mouseMoved', on, { buttons: 1 });
        await isAt(page, kept, how);
        await page.mouse('mouseReleased', on, { buttons: 0 });
        await sleep(200);
        await isAt(page, kept, `${how}, released`);
      };

      // Each way, over a move that is still being saved. It keeps showing, then lands or fails.
      for (const [i, [how, way]] of Object.entries(WAYS).entries()) {
        const fails = i < 2;
        await failNextMove(page, platform);
        await drag(page, await grip(page), { x: 70 * side, y: 0 });
        const moved = await placeOf(page);
        expect(moved !== stored, `${how}: the move did not show`);
        await callOff(how, way, moved);
        await settle(page, fails);
        await isAt(page, fails ? stored : moved, `${how}, with the earlier move ${fails ? 'refused' : 'saved'}`);
        if (fails) continue;
        // Calling it off was no undo step: the next Undo takes the move back.
        await page.press('z', CTRL);
        await isAt(page, stored, `${how}, then Undo`);
        await page.press('z', CTRL | SHIFT);
        await isAt(page, moved, `${how}, then Redo`);
        await sleep(SAVE_MS);
        stored = moved;
        side = -side;
      }

      // Ctrl+Shift+Z during a drag redoes nothing, and the next press does.
      await drag(page, await grip(page), { x: 70 * side, y: 0 });
      const moved = await placeOf(page);
      await sleep(SAVE_MS);
      await page.press('z', CTRL);
      await isAt(page, stored, 'the Undo before a Redo');
      await sleep(SAVE_MS);
      await callOff('Ctrl+Shift+Z', (p) => p.press('z', CTRL | SHIFT), stored);
      await sleep(SAVE_MS);
      await isAt(page, stored, 'after Ctrl+Shift+Z in a drag');
      await page.press('z', CTRL | SHIFT);
      await isAt(page, moved, 'the next Ctrl+Shift+Z');
      await sleep(SAVE_MS);

      // Ctrl+Z held down: the press that called the drag off undoes nothing as it repeats, after the drag too.
      const z = { key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, nativeVirtualKeyCode: 90, modifiers: CTRL };
      await callOff('Ctrl+Z held', (p) => p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...z }), moved);
      await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...z, autoRepeat: true });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...z });
      await sleep(SAVE_MS);
      await isAt(page, moved, 'after the repeat of a held Ctrl+Z');

      // The same with the focus gone to a field by the repeat: what was typed there stays.
      const SEARCH = 'input.search';
      const typed = () => page.evaluate<string>(`document.querySelector('${SEARCH}').value`);
      await page.click(SEARCH);
      await page.type('F93');
      await callOff('Ctrl+Z held over a field', async (p) => {
        await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...z });
        await p.evaluate(`document.querySelector('${SEARCH}').focus()`);
        await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...z, autoRepeat: true });
        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', ...z });
      }, moved);
      expect((await typed()) === 'F93', `the repeat of a held Ctrl+Z changed the field to "${await typed()}"`);
      await page.click(SEARCH);
      await page.press('a', CTRL);
      await page.press('Backspace');

      // The left button let go before the right one: still no menu. A later right-click opens it.
      const held = await take(page, await grip(page), { x: 30, y: 40 });
      await page.mouse('mousePressed', held, { button: 'right', buttons: 3 });
      await page.mouse('mouseReleased', held, { buttons: 2 });
      await page.mouse('mouseReleased', held, { button: 'right', buttons: 0 });
      await sleep(200);
      expect(await page.evaluate<boolean>(MENU_CLOSED), 'a menu opened after the left button was let go first');
      await isAt(page, moved, 'the left button let go first');
      await page.clickAt(await grip(page), { button: 'right' });
      await page.waitFor(MENU_OPEN, 'the menu of a later right-click');
      await page.press('Escape');
      await page.waitFor(MENU_CLOSED, 'the menu closed');

      // Escape that calls a drag off leaves a rename that has the focus.
      const NAMING = `document.activeElement?.classList.contains('folder-name-input')`;
      await page.click('button[title="New folder"]');
      await page.waitFor(NAMING, 'the new folder’s name, to type');
      // A name of its own: the folder stays, and F68 makes its own "New folder".
      await page.press('a', CTRL);
      await page.type('F93 Folder');
      await page.press('Enter');
      const row = `${FOLDER_ROW('F93 Folder')}.querySelector('.entity-row')`;
      await page.waitFor(`!!${FOLDER_ROW('F93 Folder')}?.querySelector('.entity-name')`, 'the folder named');
      await callOff('Escape with a rename open', async (p) => {
        await p.evaluate(`${row}.focus()`);
        await p.press('F2');
        await p.waitFor(NAMING, 'the rename open during the drag');
        await p.press('Escape');
        expect(await p.evaluate<boolean>(NAMING), 'Escape closed the rename too');
      }, moved);
      await page.press('Escape');
      await page.waitFor(`!(${NAMING})`, 'the next Escape closes the rename');

      // A finger. The browser captures it for what it touched before the app takes it over, which is no lost capture;
      // and its cancel is the browser's own pointercancel.
      const touch = (type: string, at?: Point) => page.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
      const swipe = async (dx: number) => {
        const from = await grip(page);
        await touch('touchStart', from);
        for (const step of [0.5, 1]) await touch('touchMove', { x: from.x + dx * step, y: from.y });
      };
      await swipe(-60 * side);
      await touch('touchEnd');
      await sleep(SAVE_MS);
      const swiped = await placeOf(page);
      expect(swiped !== moved, 'a drag by touch did not move the card');
      await swipe(60 * side);
      expect((await placeOf(page)) !== swiped, 'the card did not follow the finger');
      await touch('touchCancel');
      await isAt(page, swiped, 'a cancelled touch');
      await sleep(SAVE_MS);

      await reload(page);
      await showWhiteboard(page);
      await isAt(page, swiped, 'after a reload');
      await page.evaluate(`document.querySelector('[aria-label="Remove ${NAME} from the board"]').click()`);
      await page.waitFor(`!(${await cardExpr(NAME)})`, 'the card removed');

      // A painted board, where only the card in use is an element.
      await onLargeBoard(target, async () => {
        await page.click('.zoom-controls button', 'Fit');
        await page.waitFor(PAINTED, 'the painted board');
        await zoomTo(page, 0.15, ONE.at);
        const node = `.board-node[data-board-id="${ONE.id}"]`;
        let from = await middleOf(page, ONE.at);
        for (const how of ['Escape', 'Ctrl+Z', 'a lost capture']) {
          await hoverSays(page, from, ONE.name, `painted, ${how}`);
          await failNextMove(page, platform);
          await drag(page, from, { x: 60, y: 40 });
          from = { x: from.x + 60, y: from.y + 40 };
          await hoverSays(page, from, ONE.name, `painted, ${how}: the move still being saved`);
          const at = await take(page, from, { x: 50, y: -30 });
          await WAYS[how](page, at, node);
          const on = { x: at.x + 3, y: at.y + 2 };
          await page.mouse('mouseMoved', on, { buttons: 1 });
          await page.mouse('mouseReleased', on, { buttons: 0 });
          await hoverSays(page, from, ONE.name, `painted, ${how}: called off`);
          await settle(page, false);
          await hoverSays(page, from, ONE.name, `painted, ${how}: saved`);
        }
        await reload(page);
        await page.waitFor(PAINTED, 'the board, zoomed out as it was left');
        const k = await page.evaluate<number>(`new DOMMatrix(getComputedStyle(document.querySelector('.canvas-world')).transform).a`);
        await hoverSays(page, await middleOf(page, { x: ONE.at.x + 180 / k, y: ONE.at.y + 120 / k }), ONE.name, 'painted, after a reload');
      });
    },
  },
];
