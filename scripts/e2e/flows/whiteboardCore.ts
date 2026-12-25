// Whiteboard placement, dragging, pan/zoom, edges, and double-click navigation (F16–F20).

import { CTRL, sleep } from '../cdp';
import {
  BOTH,
  SAVE_MS,
  card,
  cardExpr,
  clickUndo,
  dropOnBoard,
  eventually,
  expect,
  reload,
  showWhiteboard,
  type Flow,
} from './helpers';

export const whiteboardCoreFlows: Flow[] = [
  {
    id: 'F16',
    name: 'whiteboard: drag a note from the list onto the board; it stays after a reload',
    platforms: BOTH,
    needs: ['F02'],
    async run({ page }) {
      await showWhiteboard(page);
      // The toolbar is one row even in a narrow pane (a wrapped hint pushed the board down).
      const toolbar = await page.evaluate<number>(`document.querySelector('.canvas-toolbar').getBoundingClientRect().height`);
      expect(toolbar < 48, `the whiteboard toolbar wraps: ${toolbar} px tall`);
      await dropOnBoard(page, 'E2E Alpha');
      await sleep(SAVE_MS);
      await reload(page);
      await showWhiteboard(page);
      await eventually(() => card(page, 'E2E Alpha'), Boolean, () => 'the card is gone after a reload');
    },
  },
  {
    id: 'F17',
    name: 'whiteboard: move a card; the position is saved',
    platforms: BOTH,
    needs: ['F16'],
    async run({ page }) {
      await showWhiteboard(page);
      const before = await card(page, 'E2E Alpha');
      expect(before, 'no card to move');
      const from = { x: before.x + before.w / 2, y: before.y + 12 };
      await page.pointerDrag(from, { x: from.x + 160, y: from.y + 90 });
      await sleep(SAVE_MS);
      const after = (await eventually(
        () => card(page, 'E2E Alpha'),
        (c) => !!c && Math.abs(c.x - before.x - 160) < 4 && Math.abs(c.y - before.y - 90) < 4,
        (c) => `the card did not move (${JSON.stringify({ before, after: c })})`,
      ))!;
      await reload(page);
      await showWhiteboard(page);
      await eventually(
        () => card(page, 'E2E Alpha'),
        (c) => !!c && Math.abs(c.x - after.x) < 4 && Math.abs(c.y - after.y) < 4,
        (c) => `the new position was not saved (${JSON.stringify({ saved: after, reloaded: c })})`,
      );
    },
  },
  {
    id: 'F18',
    name: 'whiteboard: pan by dragging the background; zoom with Ctrl+scroll and the buttons',
    platforms: BOTH,
    needs: ['F16'],
    async run({ page }) {
      await showWhiteboard(page);
      const before = (await card(page, 'E2E Alpha'))!;
      const viewport = await page.evaluate<{ x: number; y: number; w: number; h: number }>(`(() => {
        const r = document.querySelector('.canvas-viewport').getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      })()`);
      // A point on bare board: no card, edge or toast over it (a fixed corner sometimes had one).
      const empty = await page.evaluate<{ x: number; y: number } | null>(`(() => {
        const r = document.querySelector('.canvas-viewport').getBoundingClientRect();
        for (let y = r.top + 60; y < r.bottom - 60; y += 40) {
          for (let x = r.left + 40; x < r.right - 140; x += 40) {
            const el = document.elementFromPoint(x, y);
            if (el && (el.classList.contains('canvas-viewport') || el.classList.contains('canvas-world') || el.closest('.canvas-edges') && !el.closest('.edge-label, .dot'))) return { x, y };
          }
        }
        return null;
      })()`);
      expect(empty, 'no bare board to start a pan from');
      await page.pointerDrag(empty, { x: empty.x + 70, y: empty.y - 40 });
      // Pointer moves render a frame later than the release: on a slow runner the last step of the
      // drag was still pending when a one-time read measured it (7/8 of the pan, CI 2026-12-03).
      const under = await page.evaluate<string>(`(() => { const e = document.elementFromPoint(${empty.x}, ${empty.y}); return e ? e.tagName + '.' + e.className : 'nothing'; })()`);
      await eventually(
        () => card(page, 'E2E Alpha'),
        (c) => !!c && Math.abs(c.x - before.x - 70) < 4 && Math.abs(c.y - before.y + 40) < 4,
        (c) => `the board did not pan (from ${JSON.stringify(empty)} on ${under}; card ${JSON.stringify(before)} -> ${JSON.stringify(c)})`,
      );
      // With text selected on the page, a press on the board is the browser's cue to drag that text: it took the
      // pointer after a few pixels, and the board stopped (2026-12-23).
      await page.evaluate(`document.activeElement?.blur()`);
      await page.press('a', CTRL);
      for (let pan = 1; pan <= 3; pan++) {
        const from = (await card(page, 'E2E Alpha'))!;
        const [dx, dy] = pan % 2 ? [-60, 30] : [60, -30];
        await page.pointerDrag(empty, { x: empty.x + dx, y: empty.y + dy });
        await eventually(
          () => card(page, 'E2E Alpha'),
          (c) => !!c && Math.abs(c.x - from.x - dx) < 4 && Math.abs(c.y - from.y - dy) < 4,
          (c) => `pan ${pan} with text selected stopped short (card ${JSON.stringify(from)} -> ${JSON.stringify(c)}, not ${dx},${dy})`,
        );
      }
      const zoom = () => page.text('.zoom-level');
      expect((await zoom()).includes('100'), `zoom starts at ${await zoom()}`);
      await page.wheel({ x: viewport.x + viewport.w / 2, y: viewport.y + viewport.h / 2 }, -400, CTRL);
      await page.waitFor(`!document.querySelector('.zoom-level').textContent.includes('100%')`, 'Ctrl+scroll zoom');
      await page.click('.zoom-level');
      await page.waitFor(`document.querySelector('.zoom-level').textContent.includes('100%')`, 'zoom reset');
      await page.click('[aria-label="Zoom out"]');
      await page.waitFor(`!document.querySelector('.zoom-level').textContent.includes('100%')`, 'the − button');
      await page.click('.zoom-level');
    },
  },
  {
    id: 'F19',
    name: 'whiteboard: × removes a card, Undo puts it back',
    platforms: BOTH,
    needs: ['F10'],
    async run({ page }) {
      await showWhiteboard(page);
      await dropOnBoard(page, 'E2E Beta', { x: -200, y: -120 });
      await page.hover('.board-node', 'E2E Beta');
      const remove = await page.evaluate<{ x: number; y: number }>(`(() => {
        const node = [...document.querySelectorAll('.board-node')].find((n) => n.textContent.includes('E2E Beta'));
        const r = node.querySelector('.node-remove').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await page.clickAt(remove);
      await page.waitFor(`!(${await cardExpr('E2E Beta')})`, 'the card removed');
      await clickUndo(page);
      await page.waitFor(await cardExpr('E2E Beta'), 'the card back');
    },
  },
  {
    id: 'F20',
    name: 'whiteboard: double-click a card opens it in the editor',
    platforms: BOTH,
    needs: ['F16'],
    async run({ page }) {
      await showWhiteboard(page);
      await page.doubleClick('.board-node .card-title', 'E2E Alpha');
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Alpha'`, 'the editor on E2E Alpha');
    },
  },
];
