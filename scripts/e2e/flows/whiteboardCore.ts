// Whiteboard placement, dragging, pan/zoom, edges, and double-click navigation (F16–F20).

import { CTRL, SHIFT, sleep, type Page } from '../cdp';
import type { Platform } from '../targets';
import {
  BOTH,
  SAVE_MS,
  WRITE_FAILED,
  card,
  cardExpr,
  clickUndo,
  dropOnBoard,
  eventually,
  expect,
  newNote,
  pickItem,
  reload,
  rightClickAt,
  rowCenter,
  showEditor,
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
  {
    id: 'F90',
    name: 'whiteboard: while the cards are still loading, Fit, + Add and a drop from the list change nothing; they work once they are there; + Add and Show on the whiteboard never move a card an Undo has just put back',
    platforms: BOTH,
    needs: ['F16'],
    async run({ page, platform }) {
      const view = () => page.evaluate<string>(`document.querySelector('.canvas-world').style.transform`);
      const cardsDrawn = () => eventually(() => page.count('.board-node'), (n) => n > 0, () => 'no cards once the board was read');
      const fitDisabled = () => page.count('.zoom-controls button:disabled');
      const select = async (name: string) => {
        await showEditor(page);
        await page.clickAt(await rowCenter(page, name));
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === ${JSON.stringify(name)}`, `"${name}" selected`);
      };
      /** Opens the board with its cards held back, runs `check`, then lets them come. `mine`: the view it opens with. */
      const whileLoading = async (mine: string, check: () => Promise<void>) => {
        await showEditor(page);
        await holdBoard(page, platform);
        try {
          await showWhiteboard(page);
          await eventually(view, (now) => now === mine, (now) => `the board opened at ${now}, not ${mine}`);
          expect(!(await page.count('.board-node')), 'the cards were not held back');
          await check();
        } finally {
          await page.evaluate('window.e2eRelease()');
        }
        await cardsDrawn();
      };
      await newNote(page, 'F90 Add');

      // A view of our own, not the one a Fit gives, with E2E Alpha, which is on the board, selected.
      await select('E2E Alpha');
      await showWhiteboard(page);
      await cardsDrawn();
      await page.click('.zoom-controls button', 'Fit');
      await page.click('[aria-label="Zoom out"]');
      await page.wheel(await page.center('.canvas-viewport'), 60);
      await sleep(SAVE_MS);
      const mine = await view();
      const place = (await card(page, 'E2E Alpha'))!;
      expect(place, 'no card to keep in place');
      const unchanged = async (when: string) => {
        await eventually(view, (now) => now === mine, (now) => `${when}, the view moved: ${mine} -> ${now}`);
        const now = await card(page, 'E2E Alpha');
        expect(!!now && Math.abs(now.x - place.x) < 2 && Math.abs(now.y - place.y) < 2, `${when}, the card moved: ${JSON.stringify({ place, now })}`);
      };

      // The same drag, while the cards load and once they are there. Whether a drop zone took it is asked of the
      // app's root, after React's handlers and before the window's guard, which takes what no zone did.
      const dragAlpha = async () => {
        await page.evaluate(`document.getElementById('root').addEventListener('dragover', (e) => (window.e2eTaken = e.defaultPrevented), { once: true })`);
        const middle = await page.center('.canvas-viewport');
        // To the side the card isn't on: a Fit can leave it just where a fixed spot would drop it.
        const side = place.x + place.w / 2 > middle.x ? -80 : 80;
        await page.html5Drag(await rowCenter(page, 'E2E Alpha'), { x: middle.x + side, y: middle.y + 40 });
        return page.evaluate<boolean>('window.e2eTaken');
      };
      await whileLoading(mine, async () => {
        await page.click('.zoom-controls button', 'Fit');
        expect((await view()) === mine, `Fit before the cards were there moved the view: ${mine} -> ${await view()}`);
        expect((await fitDisabled()) === 1, 'Fit is not disabled while the cards are loading');
        expect(!(await page.count('.canvas-add')), '+ Add was offered for a note that may be on the board already');
        expect((await dragAlpha()) === false, 'the board took a drop while the cards were loading');
      });
      await unchanged('once the cards were there');
      await sleep(SAVE_MS);
      await reload(page);
      await showWhiteboard(page);
      await cardsDrawn();
      await unchanged('after a reload');
      expect((await dragAlpha()) === true, 'the board refused the drop with the cards there');
      await eventually(() => card(page, 'E2E Alpha'), (now) => !!now && Math.abs(now.x - place.x) > 20, () => 'the drop did not move the card');
      await sleep(SAVE_MS);
      await page.evaluate('document.activeElement?.blur()');
      await page.press('z', CTRL);
      await eventually(() => card(page, 'E2E Alpha'), (now) => !!now && Math.abs(now.x - place.x) < 2, () => 'the drop was not undone');
      await sleep(SAVE_MS);

      // Once they are there, both work.
      await select('F90 Add');
      await whileLoading(mine, async () => {
        expect(!(await page.count('.canvas-add')), '+ Add was offered while the cards were loading');
      });
      expect((await fitDisabled()) === 0, 'Fit is still disabled with the cards there');
      await page.click('.canvas-add');
      await page.waitFor(await cardExpr('F90 Add'), 'the card that + Add puts on the board');
      await page.click('.zoom-controls button', 'Fit');
      await eventually(view, (now) => now !== mine, () => 'Fit did nothing with the cards there');
      // Back as it was, for the flows after.
      // Its own button, clicked directly: the flows before leave cards that can lie over it.
      const removeAdded = async () => {
        await page.evaluate(`document.querySelector('[aria-label="Remove F90 Add from the board"]').click()`);
        await page.waitFor(`!(${await cardExpr('F90 Add')})`, 'the added card removed');
      };
      // An undone + Add takes the card off again.
      await page.evaluate('document.activeElement?.blur()');
      await page.press('z', CTRL);
      await page.waitFor(`!(${await cardExpr('F90 Add')})`, 'the + Add undone');

      // An Undo the board hasn't read yet: + Add and Show on the whiteboard still see no card, and must not move it.
      await dropOnBoard(page, 'F90 Add', { x: -200, y: -120 });
      await sleep(SAVE_MS);
      /** Where F90 Add is from E2E Alpha, which the view's moves take along. */
      const fromAlpha = async () => {
        const [added, alpha] = [(await card(page, 'F90 Add'))!, (await card(page, 'E2E Alpha'))!];
        return { x: added.x - alpha.x, y: added.y - alpha.y };
      };
      const was = await fromAlpha();
      const stale: Array<[string, () => Promise<void>]> = [
        ['+ Add', () => page.click('.canvas-add')],
        ['Show on the whiteboard', async () => {
          await rightClickAt(page, await rowCenter(page, 'F90 Add'));
          await pickItem(page, 'Show on the whiteboard');
        }],
      ];
      for (const [how, press] of stale) {
        await removeAdded();
        await sleep(SAVE_MS);
        await holdBoard(page, platform);
        try {
          await clickUndo(page);
          await sleep(SAVE_MS);
          expect(!(await page.evaluate<boolean>(await cardExpr('F90 Add'))), 'the read after Undo was not held back');
          await press();
          await sleep(SAVE_MS);
        } finally {
          await page.evaluate('window.e2eRelease()');
        }
        await page.waitFor(await cardExpr('F90 Add'), 'the card that Undo put back');
        await sleep(SAVE_MS);
        await reload(page);
        await showWhiteboard(page);
        await page.waitFor(await cardExpr('F90 Add'), 'the card after a reload');
        await sleep(SAVE_MS);
        const now = await fromAlpha();
        expect(Math.abs(now.x - was.x) < 2 && Math.abs(now.y - was.y) < 2, `${how} moved the card: ${JSON.stringify({ was, now })}`);
        expect(!(await page.count('.toast-error')), `${how} showed an error`);
        await select('F90 Add');
        await showWhiteboard(page);
      }
      await removeAdded();
      await page.click('.zoom-level');
    },
  },
  {
    id: 'F92',
    name: 'whiteboard: a card dropped again right after an Undo lands where it was dropped; a hub move that failed is not brought back by hiding the hub and showing it',
    platforms: BOTH,
    needs: ['F13', 'F16'],
    async run({ page, platform }) {
      /** Where a node is on the board, in its own coordinates, which a pan or a zoom doesn't change. '' if not drawn. */
      const placeOf = (title: string) =>
        page.evaluate<string>(`(() => {
          const n = [...document.querySelectorAll('.board-node')].find((n) => n.getAttribute('aria-label') === ${JSON.stringify(title)});
          return n ? n.style.left + ' ' + n.style.top : '';
        })()`);
      await newNote(page, 'F92 Drop');
      await showWhiteboard(page);
      await eventually(() => page.count('.board-node'), (n) => n > 0, () => 'no board');

      // A drop again after an Undo that the board hasn't read: it still draws the card.
      await dropOnBoard(page, 'F92 Drop', { x: -200, y: -120 });
      await page.waitFor(await cardExpr('F92 Drop'), 'the dropped card');
      await sleep(SAVE_MS);
      const first = await placeOf('F92 Drop');
      await holdBoard(page, platform);
      try {
        await page.evaluate('document.activeElement?.blur()');
        await page.press('z', CTRL);
        await page.waitFor(`document.querySelector('.toast')?.textContent.includes('Undone: Added “F92 Drop”')`, 'the Undo landed');
        expect((await placeOf('F92 Drop')) === first, 'the read after Undo was not held back');
        await dropOnBoard(page, 'F92 Drop', { x: 200, y: 120 });
        await sleep(SAVE_MS);
      } finally {
        await page.evaluate('window.e2eRelease()');
      }
      await sleep(SAVE_MS);
      const dropped = await placeOf('F92 Drop');
      // Its middle (of a card's 200 × 76, at the board's zoom) is at the point it was let go, as dropOnBoard picks it.
      const off = await page.evaluate<number>(`(() => {
        const v = document.querySelector('.canvas-viewport').getBoundingClientRect();
        const card = document.querySelector('.board-node[aria-label="F92 Drop"]');
        const r = card.getBoundingClientRect();
        const k = r.width / card.offsetWidth;
        const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
        return Math.hypot(r.left + 100 * k - clamp(v.left + v.width / 2 + 200, v.left + 80, v.right - 80),
          r.top + 38 * k - clamp(v.top + v.height / 2 + 120, v.top + 80, v.bottom - 80));
      })()`);
      expect(off < 3 && dropped !== first, `the card is at "${dropped}", ${off} px from where it was dropped`);
      expect(!(await page.count('.toast-error')), 'the drop showed an error');
      await reload(page);
      await showWhiteboard(page);
      await eventually(() => placeOf('F92 Drop'), (now) => now === dropped, (now) => `after a reload the card is at "${now}", not "${dropped}"`);
      await page.evaluate(`document.querySelector('[aria-label="Remove F92 Drop from the board"]').click()`);
      await page.waitFor(`!(${await cardExpr('F92 Drop')})`, 'the card removed');

      // A hub move that fails, with the hub hidden while it is under way. The hub: F13's relation of three, once
      // two of its members are on the board.
      const addBeta = !(await placeOf('E2E Beta'));
      if (addBeta) await dropOnBoard(page, 'E2E Beta', { x: -120, y: 120 });
      await page.waitFor(`!!document.querySelector('.board-node.hub [aria-label^="Hide "]')`, 'the hub of three members');
      await sleep(SAVE_MS);
      const name = await page.evaluate<string>(`document.querySelector('.board-node.hub:has([aria-label^="Hide "])').getAttribute('aria-label')`);
      const hub = `.board-node.hub[aria-label=${JSON.stringify(name)}]`;
      const dragHub = async (dx: number, dy: number) => {
        await page.click('.zoom-controls button', 'Fit');
        await sleep(SAVE_MS);
        // A point of the hub that no card lies over.
        const from = await page.evaluate<{ x: number; y: number }>(`(() => {
          const hub = document.querySelector(${JSON.stringify(hub)});
          const r = hub.getBoundingClientRect();
          for (const fy of [0.5, 0.2, 0.8]) for (const fx of [0.5, 0.15, 0.85]) {
            const at = { x: r.left + r.width * fx, y: r.top + r.height * fy };
            const hit = document.elementFromPoint(at.x, at.y);
            if (hit && hub.contains(hit) && !hit.closest('button')) return at;
          }
          throw new Error('the hub is covered');
        })()`);
        const to = { x: from.x + dx, y: from.y + dy };
        await page.mouse('mouseMoved', from, { button: 'none' });
        await page.mouse('mousePressed', from);
        await page.mouse('mouseMoved', to, { buttons: 1 });
        await page.mouse('mouseReleased', to);
      };
      // Still automatic. Hidden, then Show after an Undo the board hasn't read: it still draws no hub, and the
      // store no longer has the hidden placement.
      const landed = (what: string) => page.waitFor(`document.querySelector('.toast')?.textContent.includes('${what}:')`, `the ${what} landed`);
      const key = async (k: string, modifiers: number) => {
        await page.evaluate('document.activeElement?.blur()');
        await page.press(k, modifiers);
      };
      await page.evaluate(`document.querySelector(${JSON.stringify(`${hub} [aria-label^="Hide "]`)}).click()`);
      await page.waitFor(`!document.querySelector(${JSON.stringify(hub)})`, 'the automatic hub hidden');
      await holdBoard(page, platform);
      try {
        await clickUndo(page);
        await landed('Undone');
        await rightClickAt(page, await rowCenter(page, name));
        await pickItem(page, 'Show on the whiteboard');
        await sleep(SAVE_MS);
      } finally {
        await page.evaluate('window.e2eRelease()');
      }
      await page.waitFor(`!!document.querySelector(${JSON.stringify(hub)})`, 'the hub shown');
      expect(!(await page.count('.toast-error')), 'Show after an unread Undo showed an error');
      await key('z', CTRL); // the showing: automatic again
      await sleep(SAVE_MS);

      // "+N hidden" on a hub that was placed meanwhile (a Redo the board hasn't read) leaves it where it was put.
      const automatic = await placeOf(name);
      await dragHub(40, 30);
      await sleep(SAVE_MS);
      const put = await placeOf(name);
      await key('z', CTRL);
      await eventually(() => placeOf(name), (now) => now === automatic, (now) => `the move was not undone: "${now}"`);
      await holdBoard(page, platform);
      try {
        await key('z', CTRL | SHIFT);
        await landed('Redone');
        await page.evaluate(`document.querySelector(${JSON.stringify(`${hub} .hidden-badge`)}).click()`);
        await sleep(SAVE_MS);
      } finally {
        await page.evaluate('window.e2eRelease()');
      }
      await eventually(() => placeOf(name), (now) => now === put, (now) => `after +N hidden the hub is at "${now}", not at "${put}"`);
      for (let i = 0; i < 2; i++) {
        await key('z', CTRL); // the members, then the move
        await sleep(SAVE_MS);
      }

      await dragHub(40, 30); // pinned: from here on it has a stored place
      await sleep(SAVE_MS);
      const stored = await placeOf(name);
      await failNextMove(page, platform);
      await dragHub(-60, 50);
      await page.evaluate(`document.querySelector(${JSON.stringify(`${hub} [aria-label^="Hide "]`)}).click()`);
      await sleep(SAVE_MS);
      await page.evaluate('window.e2eFail()');
      await page.waitFor(`!!document.querySelector('.toast-error')`, 'the failed move reported');
      await page.waitFor(`!document.querySelector(${JSON.stringify(hub)})`, 'the hub hidden');
      await rightClickAt(page, await rowCenter(page, name));
      await pickItem(page, 'Show on the whiteboard');
      await eventually(() => placeOf(name), (now) => now === stored, (now) => `the hub is at "${now}", not at its stored place "${stored}"`);
      // Automatic again for the flows after: undo the showing, the hiding and the first move.
      for (let i = 0; i < 3; i++) {
        await page.evaluate('document.activeElement?.blur()');
        await page.press('z', CTRL);
        await sleep(SAVE_MS);
      }
      await page.waitFor(`!!document.querySelector(${JSON.stringify(`${hub}.auto`)})`, 'the hub automatic again');
      if (addBeta) await page.evaluate(`document.querySelector('[aria-label="Remove E2E Beta from the board"]').click()`);
    },
  },
];

/**
 * The next write of a card placement waits until window.e2eFail(), then fails, or until window.e2eSave(), then
 * goes through. Writes made meanwhile queue behind it.
 */
export async function failNextMove(page: Page, platform: Platform): Promise<void> {
  if (platform === 'desktop') {
    await page.evaluate(`(() => {
      const send = window.fetch;
      let settle, taken = false;
      const gate = new Promise((resolve) => (settle = resolve));
      window.fetch = async (url, init) => {
        const request = String(url).includes('store_call') && JSON.parse(JSON.parse(init.body).request);
        if (!taken && request && request.op === 'commit' && request.writes.placements.length > 0) {
          taken = true;
          if (await gate) return send(url, { ...init, body: JSON.stringify({ request: JSON.stringify({ op: ${JSON.stringify(WRITE_FAILED)} }) }) });
        }
        return send(url, init);
      };
      window.e2eFail = () => { window.fetch = send; settle(true); };
      window.e2eSave = () => { window.fetch = send; settle(false); };
    })()`);
    return;
  }
  await page.evaluate(`(() => {
    const put = IDBObjectStore.prototype.put;
    let taken = false, fail;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      if (!taken && this.name === 'placements') {
        taken = true;
        const store = this;
        // A transaction stays open as long as it has a request under way.
        const wait = () => { store.count().onsuccess = () => (fail === undefined ? wait() : fail && abort()); };
        const abort = () => {
          // What the app is told, and logs: the message the runner expects of a write made to fail.
          Object.defineProperty(store.transaction, 'error', { value: new Error(${JSON.stringify(WRITE_FAILED)}) });
          store.transaction.abort();
        };
        wait();
      }
      return request;
    };
    window.e2eFail = () => {
      IDBObjectStore.prototype.put = put;
      // Dexie's error for it prints as its class name alone: log its message, which the runner knows.
      const log = console.error;
      console.error = (...args) => log(...args.map((a) => (String(a?.message).includes(${JSON.stringify(WRITE_FAILED)}) ? a.message : a)));
      fail = true;
    };
    window.e2eSave = () => {
      IDBObjectStore.prototype.put = put;
      fail = false;
    };
  })()`);
}

/**
 * Holds the board's cards back until window.e2eRelease(), while its pan and zoom still load: a large board, or a
 * slow disk. On the desktop the request waits. In a browser every store read is one transaction over all the
 * tables, so only the app's news that the board's read is done is held.
 */
export async function holdBoard(page: Page, platform: Platform): Promise<void> {
  if (platform === 'desktop') {
    await page.evaluate(`(() => {
      const send = window.fetch;
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      window.fetch = async (url, init) => {
        if (String(url).includes('store_call') && JSON.parse(JSON.parse(init.body).request).op === 'queryBoard') await gate;
        return send(url, init);
      };
      window.e2eRelease = () => { window.fetch = send; release(); };
    })()`);
    return;
  }
  await page.evaluate(`(() => {
    const held = [];
    const taken = new WeakSet();
    // The board's read is the one that asks for many placements at once.
    const undo = [[IDBObjectStore.prototype, (of) => of], [IDBIndex.prototype, (of) => of.objectStore]].flatMap(([proto, storeOf]) =>
      ['getAll', 'openCursor'].map((name) => {
        const read = proto[name];
        proto[name] = function (...args) {
          const { name: table, transaction: tx } = storeOf(this);
          if (table === 'placements' && !taken.has(tx)) {
            taken.add(tx);
            const done = tx.oncomplete;
            tx.oncomplete = (event) => held.push(() => done.call(tx, event));
          }
          return read.apply(this, args);
        };
        return () => (proto[name] = read);
      }),
    );
    window.e2eRelease = () => {
      for (const restore of undo) restore();
      for (const done of held.splice(0)) done();
    };
  })()`);
}
