// How long the whiteboard takes to open, drag one card or all of them, pan, zoom and draw a box as it grows, zoomed in and with everything in
// view: the median and the slowest steps (P95). Results: docs/architecture/canvas.md (Large boards).
//
//   bun run bench:board                  # 1,000, 5,000 and 10,000 cards, each with twice as many connections, in a browser
//   bun run bench:board desktop 10000    # the release desktop app (bun tauri build --no-bundle first)
//
// Run nothing heavy beside it. It works on any board that keeps .canvas-viewport, .canvas-world and Fit: it finds
// the cards by where they were put, not by what the page draws.

import { launchBrowser, launchDesktop, type Platform } from '../e2e/targets';
import { reload, waitReady } from '../e2e/flows';
import { COLUMN, ROW, VIEW_ID, boardRows } from '../e2e/boardRows';
import { CTRL, sleep, type Page } from '../e2e/cdp';

type Rows = ReturnType<typeof boardRows>;
/** Enough steps for a P95; a board that is very slow stops at the time limit, with a third of them. */
const STEPS = 60;
const STEPS_MS = 5000;
const OPENS = 3;
const args = process.argv.slice(2);
const platform: Platform = args.includes('desktop') ? 'desktop' : 'browser';
const sizes = args.map(Number).filter((n) => n > 0);

/** What the board before this one had, to take out first (desktop). */
let before: Rows | null = null;

/** Straight into the store of the app that is running, in place of the last board's; it must reload to see them. */
async function putRows(page: Page, rows: Rows): Promise<void> {
  if (platform === 'browser') {
    return page.evaluate(`new Promise((resolve, reject) => {
      const rows = ${JSON.stringify(rows)};
      const open = indexedDB.open('axiomforge');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction(Object.keys(rows), 'readwrite');
        for (const [table, list] of Object.entries(rows)) {
          tx.objectStore(table).clear();
          for (const row of list) tx.objectStore(table).put(row);
        }
        tx.oncomplete = () => { open.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    })`);
  }
  const none = { entities: [], deletedEntities: [], roles: [], deletedRoles: [], views: [], deletedViews: [], placements: [], deletedPlacements: [], placementStamps: [], meta: [], folders: [], deletedFolders: [], entityFolders: [] };
  const ids = (list: object[] = []) => (list as Array<{ id: string }>).map(({ id }) => id);
  const writes = [['deletedRoles', ids(before?.roles)], ['deletedEntities', ids(before?.entities)], ['entities', rows.entities], ['roles', rows.roles], ['placements', rows.placements]] as const;
  before = rows;
  for (const [table, list] of writes) {
    for (let i = 0; i < list.length; i += 4000) {
      const request = { op: 'commit', expectedVersion: null, writes: { ...none, [table]: list.slice(i, i + 4000) } };
      const reply = JSON.parse(await page.evaluate<string>(`window.__TAURI_INTERNALS__.invoke('store_call', { request: ${JSON.stringify(JSON.stringify(request))} })`));
      if (!reply.ok) throw new Error(`the rows were refused: ${JSON.stringify(reply)}`);
    }
  }
}

/** How many cards are no longer where the board put them, as the store has it. */
const MOVED = (viewId: string) => {
  const off = `(rows) => rows.filter((p) => p.x % ${COLUMN} || p.y % ${ROW}).length`;
  return platform === 'browser'
    ? `new Promise((resolve, reject) => {
        const open = indexedDB.open('axiomforge');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result.transaction('placements').objectStore('placements').getAll();
          all.onsuccess = () => { open.result.close(); resolve((${off})(all.result)); };
        };
      })`
    : `window.__TAURI_INTERNALS__.invoke('store_call', { request: ${JSON.stringify(JSON.stringify({ op: 'queryPlacements', viewId }))} }).then((reply) => (${off})(JSON.parse(reply).data))`;
};

/** `median / P95` of some times. */
function spread(times: number[]): string {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (share: number) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)].toFixed(0);
  return `${at(0.5)} / ${at(0.95)}`;
}

async function measureBoard(page: Page, viewId: string, cards: number): Promise<void> {
  await putRows(page, boardRows(viewId, cards));
  await reload(page);
  await waitReady(page);
  await sleep(500);
  const frame = () => page.evaluate('new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))');
  const view = () =>
    page.evaluate<{ left: number; top: number; width: number; height: number; x: number; y: number; k: number }>(`(() => {
      const r = document.querySelector('.canvas-viewport').getBoundingClientRect();
      const m = new DOMMatrix(getComputedStyle(document.querySelector('.canvas-world')).transform);
      return { left: r.left, top: r.top, width: r.width, height: r.height, x: m.e, y: m.f, k: m.a };
    })()`);

  /** From the click to the frame that shows the board, a few times over. */
  const openings = async () => {
    const times: number[] = [];
    for (let i = 0; i < OPENS; i++) {
      await page.click('.view-switch button', 'Editor');
      await page.waitFor(`!document.querySelector('.canvas-viewport')`, 'the editor');
      await sleep(150);
      times.push(
        await page.evaluate<number>(`new Promise((resolve) => {
          const began = performance.now();
          [...document.querySelectorAll('.view-switch button')].find((b) => b.textContent.includes('Whiteboard')).click();
          const look = () => (document.querySelector('.canvas-world > *') ? setTimeout(() => resolve(performance.now() - began), 0) : requestAnimationFrame(look));
          requestAnimationFrame(look);
        })`),
      );
      await sleep(150);
    }
    return times;
  };
  /** The time of each of many input events, up to the frame that shows it. */
  const steps = async (step: (i: number) => Promise<void>) => {
    const times: number[] = [];
    const began = performance.now();
    for (let i = 0; i < STEPS && (i < STEPS / 3 || performance.now() - began < STEPS_MS); i++) {
      const start = performance.now();
      await step(i);
      await frame();
      times.push(performance.now() - start);
    }
    return times;
  };
  let drags = 0;
  /** Drags one card, or with `all`, after Ctrl+A, every card, and takes that back with Ctrl+Z. */
  const drag = async (all = false) => {
    if (all) await page.press('a', CTRL);
    const moved = await page.evaluate<number>(MOVED(viewId));
    const v = await view();
    // The card nearest to the middle of the view, or one to its left for each drag before: those have moved theirs.
    const columns = Math.ceil(Math.sqrt(cards));
    const world = { x: (v.width / 2 - v.x) / v.k, y: (v.height / 2 - v.y) / v.k };
    const column = Math.min(columns - 1, Math.max(0, Math.round((world.x - 100) / COLUMN) - drags++));
    const row = Math.min(Math.floor((cards - 1) / columns) - 1, Math.max(0, Math.round((world.y - 38) / ROW)));
    // Its lower left part: labels lie on the middles of the lines, hubs between cards.
    const from = { x: v.left + v.x + (column * COLUMN + 40) * v.k, y: v.top + v.y + (row * ROW + 60) * v.k };
    await page.mouse('mouseMoved', from, { button: 'none' });
    await page.mouse('mousePressed', from);
    const times = await steps((i) => page.mouse('mouseMoved', { x: from.x + 6 + i, y: from.y + i / 2 }));
    // The drop is a write, so the board reloads: the longest the page stands still meanwhile.
    await page.evaluate(`(() => {
      window.__pause = 0;
      let last = performance.now();
      const until = last + 1500;
      const tick = () => {
        const now = performance.now();
        window.__pause = Math.max(window.__pause, now - last);
        last = now;
        if (now < until) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })()`);
    await page.mouse('mouseReleased', { x: from.x + 6 + times.length, y: from.y + times.length / 2 });
    await sleep(1600);
    const after = await view();
    if (after.x !== v.x || after.y !== v.y) throw new Error('the drag moved the board, not a card');
    const now = await page.evaluate<number>(MOVED(viewId));
    if (all ? now < cards * 0.9 : now !== moved + 1) throw new Error(`the drag moved ${now - moved} cards`);
    const pause = await page.evaluate<number>('window.__pause');
    if (all) {
      await page.press('z', CTRL);
      for (let i = 0; (await page.evaluate<number>(MOVED(viewId))) !== moved; i++) {
        if (i === 100) throw new Error('Ctrl+Z did not take the move of all back');
        await sleep(200);
      }
      await sleep(1000);
      await page.press('Escape'); // the group
    }
    return { times, pause };
  };
  /** Draws a box from an empty spot of the view across the rest of it, and calls it off: nothing is selected. */
  const box = async () => {
    if ((await page.count('.tool-switch')) === 0) return null; // a build from before there was one
    await page.click('.tool-switch button[aria-label="Select"]');
    const v = await view();
    // Zoomed in, between the cards; zoomed out, in the margin left of them.
    const from = await page.evaluate<{ x: number; y: number }>(`(() => {
      for (let y = ${v.top} + 8; y < ${v.top + v.height / 2}; y += 7) {
        for (let x = ${v.left} + 8; x < ${v.left + v.width / 2}; x += 7) {
          const world = { x: (x - ${v.left + v.x}) / ${v.k}, y: (y - ${v.top + v.y}) / ${v.k} };
          const onCard = world.x > 0 && world.y > 0 && world.x % ${COLUMN} < 210 && world.y % ${ROW} < 86;
          const hit = document.elementFromPoint(x, y);
          if (!onCard && hit?.closest('.canvas-viewport') && !hit.closest('[data-board-id]')) return { x, y };
        }
      }
    })()`);
    await page.mouse('mouseMoved', from, { button: 'none' });
    await page.mouse('mousePressed', from, { buttons: 1 });
    // Its far corner goes to and fro, so that what is in it changes with every step.
    const span = { x: v.left + v.width - 8 - from.x, y: v.top + v.height - 8 - from.y };
    const times = await steps((i) => {
      const share = (1 + Math.abs((i % 20) - 10)) / 11;
      return page.mouse('mouseMoved', { x: from.x + span.x * share, y: from.y + span.y * share }, { buttons: 1 });
    });
    if ((await page.count('.select-box')) !== 1) throw new Error('no box was drawn');
    await page.press('Escape');
    await page.mouse('mouseReleased', from, { buttons: 0 });
    await page.click('.tool-switch button[aria-label="Move view"]');
    return times;
  };
  const measure = async (where: string) => {
    const opened = await openings();
    const v = await view();
    const middle = { x: v.left + v.width / 2, y: v.top + v.height / 2 };
    const dragged = await drag();
    const panned = await steps((i) => page.wheel(middle, i % 20 < 10 ? 40 : -40));
    const zoomed = await steps((i) => page.wheel(middle, i % 20 < 10 ? 20 : -20, 2));
    const elements = await page.evaluate<number>(`document.querySelectorAll('.canvas-world *').length`);
    const boxed = await box();
    const together = await drag(true);
    console.log(`| ${cards} | ${where}, ${(v.k * 100).toFixed(1)}% | ${spread(opened)} | ${spread(dragged.times)} | ${dragged.pause.toFixed(0)} | ${spread(panned)} | ${spread(zoomed)} | ${boxed ? spread(boxed) : '—'} | ${spread(together.times)} | ${together.pause.toFixed(0)} | ${elements} |`);
  };
  /**
   * Drags a card's link handle about and calls it off, after a press at 100%: there, zoomed out to 20% in mid-drag,
   * and going to and fro across 35%, where the board becomes painted. The last also with no drag, to tell them apart.
   */
  const linkDrags = async () => {
    const found: number[][] = [];
    for (const [zoom, held, across] of [[1, true, false], [0.2, true, false], [0.36, true, true], [0.36, false, true]] as const) {
      await page.click('.zoom-controls .zoom-level');
      await sleep(500);
      if ((await page.count('.node-link')) === 0) return null; // a build from before there was one
      const v = await view();
      const middle = { x: v.left + v.width / 2, y: v.top + v.height / 2 };
      const column = Math.round(((v.width / 2 - v.x) / v.k - 100) / COLUMN);
      const row = Math.round(((v.height / 2 - v.y) / v.k - 38) / ROW);
      // The handle: the middle of the bottom edge of the card nearest the middle of the view.
      const from = { x: v.left + v.x + (column * COLUMN + 100) * v.k, y: v.top + v.y + (row * ROW + 76) * v.k };
      const buttons = held ? 1 : 0;
      const zoomTo = async (k: number) =>
        page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: middle.x, y: middle.y, deltaX: 0, deltaY: -Math.log(k / (await view()).k) / 0.002, modifiers: CTRL, buttons });
      await page.mouse('mouseMoved', { x: from.x, y: from.y - 30 }, { button: 'none' });
      await page.mouse('mouseMoved', from, { button: 'none' });
      if (held) await page.mouse('mousePressed', from, { buttons: 1 });
      if (zoom !== 1) await zoomTo(zoom);
      await sleep(300);
      found.push(
        await steps(async (i) => {
          if (across && i % 10 === 5) await zoomTo(0.34);
          if (across && i % 10 === 0) await zoomTo(0.36);
          await page.mouse('mouseMoved', { x: middle.x + ((i % 20) - 10) * 25, y: middle.y + ((i % 14) - 7) * 20 }, held ? { buttons: 1 } : { button: 'none' });
        }),
      );
      if (held) {
        if ((await page.count('.link-layer line')) !== 1) throw new Error('no link was being dragged');
        await page.press('Escape');
        await page.mouse('mouseReleased', from, { buttons: 0 });
      }
    }
    return found.map(spread);
  };
  await measure('zoomed in');
  await page.click('.zoom-controls button', 'Fit');
  await sleep(500); // kept with the database by now
  await measure('everything in view');
  // As far out as names and arrowheads are painted, near enough: the most there is to paint of the part in view.
  const v = await view();
  await page.wheel({ x: v.left + v.width / 2, y: v.top + v.height / 2 }, -Math.log(0.2 / v.k) / 0.002, 2);
  await sleep(500);
  await measure('with names');
  const linked = await linkDrags();
  if (linked) console.log(`link drag, ${cards} cards: near ${linked[0]} | out to 20% ${linked[1]} | across 35% ${linked[2]} | the same zooming with no drag ${linked[3]}`);
  await page.click('.zoom-controls .zoom-level');
  await sleep(500);
}

const target = await (platform === 'browser' ? launchBrowser() : launchDesktop());
try {
  await waitReady(target.page);
  const viewId = await target.page.evaluate<string>(VIEW_ID[platform]);
  console.log(`${platform}; ms, median / P95`);
  console.log('| Cards | View | Open | Drag a card | Pause after the drop | Pan | Zoom | Box | Drag all | Pause after that drop | Elements |\n| ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  // Smallest first: a board is put over the one before it.
  for (const cards of (sizes.length > 0 ? sizes : [1000, 5000, 10000]).sort((a, b) => a - b)) await measureBoard(target.page, viewId, cards);
} finally {
  await target.stop();
}
