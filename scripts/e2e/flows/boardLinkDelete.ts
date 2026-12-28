// "Delete the link" in the menu of a line on the whiteboard (F105; decision #155).

import { VIEW_ID } from '../boardRows';
import { CTRL, SHIFT, type Page } from '../cdp';
import type { Platform, Target } from '../targets';
import { redo, undo } from './boardGroup';
import { click, grouped, select } from './boardSelect';
import { ONE, PAINTED, bring, onLargeBoard, zoomTo } from './farBoard';
import {
  BOTH,
  MENU_CLOSED,
  MENU_OPEN,
  WRITE_FAILED,
  clickUndo,
  closeTrash,
  eventually,
  expect,
  focusBodyEnd,
  menuItems,
  openTrash,
  pickItem,
  pickSuggestion,
  reload,
  rightClickAt,
  selectNote,
  showEditor,
  showWhiteboard,
  trashHas,
  writeRows,
  type Flow,
} from './helpers';

type Point = { x: number; y: number };

const ORIGIN = { x: -12000, y: 9000 };
const card = (key: string, name: string, x: number, y: number) => ({ id: `e2e-f105-${key}`, name: `F105 ${name}`, pos: { x: ORIGIN.x + x, y: ORIGIN.y + y } });
const A = card('a', 'Alpha', 0, 0);
const B = card('b', 'Beta', 280, 110);
const C = card('c', 'Gamma', 0, 260);
const D = card('d', 'Delta', 280, 260);
const N1 = card('n1', 'Note1', 0, 440);
const N2 = card('n2', 'Note2', 280, 440);
const E = card('e', 'Echo', 1500, 0);
const F = card('f', 'Foxtrot', 1760, 0);
const G = card('g', 'Golf', 1630, 260);
const P1 = card('p1', 'Arc1', 1500, 480);
const P2 = card('p2', 'Arc2', 2000, 480);
const CARDS = [A, B, C, D, N1, N2, E, F, G, P1, P2];
const MAIN = { x: ORIGIN.x + 240, y: ORIGIN.y + 260 };
const HUB = { x: ORIGIN.x + 1730, y: ORIGIN.y + 150 };
const CURVE = { x: ORIGIN.x + 1850, y: ORIGIN.y + 460 };

const AB = 'e2e-f105-ab'; // drawn, no name (curved parallel with BA)
const BA = 'e2e-f105-ba'; // beside it, with a name (curved parallel with AB)
const STRAIGHT = 'e2e-f105-straight'; // single straight link, untitled with notes
const SELF = 'e2e-f105-self';
const HUB_ID = 'e2e-f105-hub';
const ARCS = [0, 1, 2, 3, 4].map((i) => `e2e-f105-arc-${i}`); // 5 parallel links: outer bend is 72 world units (> 6 screen px from its chord even at 25% zoom)
const AB_NAME = `${A.name} → ${B.name}`;
const ANNOTATION = 'F105 Annotation';

const PLAIN = 'Show in the Inspector|Open';
const EXPLICIT = `${PLAIN}|Show as a hub card|Delete the link`;
const SPACE = 'New note here|Add the selected note here|Fit|Zoom to 100%';

const slot = (relationId: string, targetId: string, roleName: string, sortOrder: number) => ({ id: `${relationId}-${sortOrder}`, relationId, targetId, targetBlockId: null, roleName, sortOrder });

function seedRows(viewId: string) {
  const entity = (id: string, at: number, extra: object) => ({
    id, kind: 'note', title: null as string | null, parentId: null, content: '', props: {}, linkOrigin: null as string | null,
    createdAt: at, updatedAt: at, deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], ...extra,
  });
  const link = (id: string, from: string, to: string, extra: object = {}) => ({
    entity: entity(id, 200, { kind: 'relation', linkOrigin: 'explicit', ...extra }),
    roles: [slot(id, from, 'source', 0), slot(id, to, 'target', 1)],
  });
  const notedContent = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'f105-b1' }, content: [{ type: 'text', text: ANNOTATION }] }] });
  const links = [
    link(AB, A.id, B.id),
    link(BA, B.id, A.id, { title: 'F105 Named' }),
    link(STRAIGHT, N1.id, N2.id, { content: notedContent, plainText: `${ANNOTATION}\nsecond line` }),
    link(SELF, C.id, C.id, { title: 'F105 Self' }),
    ...ARCS.map((id) => link(id, P1.id, P2.id)),
    { entity: entity(HUB_ID, 201, { kind: 'relation', linkOrigin: 'explicit', title: 'F105 Hub' }), roles: [E, F, G].map((n, i) => slot(HUB_ID, n.id, `role ${i}`, i)) },
  ];
  return {
    entities: [...CARDS.map((n, i) => entity(n.id, 100 + i, { title: n.name })), ...links.map((l) => l.entity)],
    roles: links.flatMap((l) => l.roles),
    placements: CARDS.map((n) => ({ viewId, entityId: n.id, ...n.pos, width: null, height: null, styleJson: '{}' })),
  };
}

const line = (id: string) => `[data-board-id="${id}"]`;
/** The dot or label of a line; a loop's label is the button itself. */
const button = (id: string) => `${line(id)} > button:first-child, button${line(id)}`;
const onViewport = (page: Page) => page.evaluate<boolean>(`!!document.activeElement?.matches('.canvas-viewport')`);
const inspectedId = (page: Page) => page.evaluate<string>(`document.querySelector('.inspector-details code')?.textContent ?? ''`);
const drawn = (page: Page, id: string) => page.waitFor(`!!document.querySelector('${line(id)}')`, `the line ${id}`);
const gone = (page: Page, id: string) => page.waitFor(`!document.querySelector('${line(id)}')`, `the line ${id} gone`);
const toastSays = (page: Page, text: string) => page.waitFor(`[...document.querySelectorAll('.toast span')].some((s) => s.textContent === ${JSON.stringify(text)})`, `the toast "${text}"`);
const outlinedLine = (page: Page) => page.evaluate<string>(`document.querySelector('.menu-target')?.dataset.boardId ?? ''`);

/** Maps a world point to viewport coordinates on the current board (elements or painted). */
const onPage = (page: Page, { x, y }: Point) =>
  page.evaluate<Point>(`(() => {
    const r = document.querySelector('.canvas-viewport').getBoundingClientRect();
    const [, tx, ty, k] = document.querySelector('.canvas-world').style.transform.match(/translate\\(([-\\d.e]+)px, ([-\\d.e]+)px\\) scale\\(([-\\d.e]+)\\)/).map(Number);
    return { x: r.left + tx + ${x} * k, y: r.top + ty + ${y} * k };
  })()`);

/** Reads one entity row directly from storage (IndexedDB or SQLite). */
async function readEntity(page: Page, platform: Platform, id: string): Promise<{ deletedAt: number | null; updatedAt: number; linkOrigin: string | null; hostId: string | null } | null> {
  if (platform === 'desktop') {
    return page.evaluate(`window.__TAURI_INTERNALS__.invoke('store_call', { request: ${JSON.stringify(JSON.stringify({ op: 'getEntities', ids: [id] }))} }).then((r) => JSON.parse(r).data[0] ?? null)`);
  }
  return page.evaluate(`new Promise((resolve, reject) => {
    const open = indexedDB.open('axiomforge');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const req = open.result.transaction('entities').objectStore('entities').get(${JSON.stringify(id)});
      req.onsuccess = () => { open.result.close(); resolve(req.result ?? null); };
      req.onerror = () => { open.result.close(); reject(req.error); };
    };
  })`);
}

/** Marks an entity soft-deleted straight in storage behind the board's back (for stale-menu checks). */
async function markDeletedInStorage(page: Page, platform: Platform, id: string, ts: number): Promise<void> {
  if (platform === 'desktop') {
    await page.evaluate(`(async () => {
      const got = JSON.parse(await window.__TAURI_INTERNALS__.invoke('store_call', { request: ${JSON.stringify(JSON.stringify({ op: 'getEntities', ids: [id] }))} })).data[0];
      const reply = JSON.parse(await window.__TAURI_INTERNALS__.invoke('store_call', { request: JSON.stringify({ op: 'commit', expectedVersion: null, writes: { entities: [{ ...got, deletedAt: ${ts}, deleteCause: 'user', updatedAt: ${ts} }] } }) }));
      if (!reply.ok) throw new Error(JSON.stringify(reply));
    })()`);
    return;
  }
  await page.evaluate(`new Promise((resolve, reject) => {
    const open = indexedDB.open('axiomforge');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(['entities', 'summaries'], 'readwrite');
      const req = tx.objectStore('entities').get(${JSON.stringify(id)});
      req.onsuccess = () => {
        const row = { ...req.result, deletedAt: ${ts}, deleteCause: 'user', updatedAt: ${ts} };
        tx.objectStore('entities').put(row);
        const sreq = tx.objectStore('summaries').get(${JSON.stringify(id)});
        sreq.onsuccess = () => { if (sreq.result) tx.objectStore('summaries').put({ ...sreq.result, deleted: true, updatedAt: ${ts} }); };
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  })`);
}

/**
 * Waits until the store's write queue has drained: pins and unpins a note (serialized through writeQueue).
 * Never call before checking Undo, since this adds and undoes a pin step.
 */
async function settled(page: Page): Promise<void> {
  const label = await page.evaluate<string>(`document.querySelector('.entity-list [aria-label^="Pin "]').getAttribute('aria-label')`);
  const pin = `[...document.querySelectorAll('.entity-list [aria-label^="Pin "]')].find((b) => b.getAttribute('aria-label') === ${JSON.stringify(label)})`;
  await page.evaluate(`${pin}.click()`);
  await page.waitFor(`${pin}?.title === 'Unpin'`, 'queue barrier pin did not land');
  await page.press('z', CTRL);
  await page.waitFor(`${pin}?.title === 'Pin to the top'`, 'queue barrier pin was not undone');
}

/**
 * Fails ONLY the soft-delete write of `id`, ignoring any view-setting or other writes.
 * Sets `window.e2eDeleteFailed = true` when the targeted delete write is intercepted.
 */
async function failDeleteOf(page: Page, platform: Platform, id: string): Promise<void> {
  if (platform === 'desktop') {
    await page.evaluate(`(() => {
      const real = window.fetch.bind(window);
      window.e2eDeleteFailed = false;
      window.e2eRestoreDelete = () => { window.fetch = real; };
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.endsWith('/store_call') && typeof init?.body === 'string') {
          const req = JSON.parse(JSON.parse(init.body).request);
          if (req?.op === 'commit' && req.writes?.entities?.some((e) => e.id === ${JSON.stringify(id)} && e.deletedAt != null)) {
            window.e2eDeleteFailed = true;
            window.fetch = real;
            const bad = JSON.stringify({ request: JSON.stringify({ ...req, op: ${JSON.stringify(WRITE_FAILED)} }) });
            return real(input, { ...init, body: bad });
          }
        }
        return real(input, init);
      };
    })()`);
    return;
  }
  await page.evaluate(`(() => {
    const { put } = IDBObjectStore.prototype;
    window.e2eDeleteFailed = false;
    window.e2eRestoreDelete = () => { IDBObjectStore.prototype.put = put; };
    IDBObjectStore.prototype.put = function (value, ...rest) {
      if (this.name === 'entities' && value?.id === ${JSON.stringify(id)} && value.deletedAt != null) {
        window.e2eDeleteFailed = true;
        IDBObjectStore.prototype.put = put;
        throw new Error(${JSON.stringify(WRITE_FAILED)});
      }
      return put.call(this, value, ...rest);
    };
  })()`);
}

/** Where to press a line's dot or label, checked to be that line's. */
async function spot(page: Page, id: string): Promise<Point> {
  await drawn(page, id);
  const at = await page.center(button(id));
  const hit = await page.evaluate<string>(`document.elementFromPoint(${at.x}, ${at.y})?.closest('[data-board-id]')?.dataset.boardId ?? ''`);
  expect(hit === id, `a press for ${id} at ${JSON.stringify(at)} would land on "${hit}"`);
  return at;
}

/**
 * A point on the bare stroke of edge or loop `id` (at fraction `frac` along its SVG path), plus a unit
 * perpendicular normal, the world point, and its distance to the straight chord between its ends (world units).
 * Checked to hit `.canvas-viewport`, never a dot, label or card.
 */
async function bareStroke(page: Page, id: string, frac = 0.2): Promise<{ page: Point; world: Point; normal: Point; chordDist: number }> {
  await drawn(page, id);
  const found = await page.evaluate<{ page: Point; world: Point; normal: Point; chordDist: number; hit: string }>(`(() => {
    const el = document.querySelector('${line(id)}');
    const mx = parseFloat(el.style.left), my = parseFloat(el.style.top);
    const isLoop = el.classList.contains('loop-label');
    const paths = [...document.querySelectorAll(isLoop ? '.canvas-edges path.edge-loop' : '.canvas-edges path:not(.edge-loop)')];
    const match = paths.find((p) => {
      const nums = p.getAttribute('d').match(/-?[\\d.]+(?:e-?\\d+)?/g).map(Number);
      if (isLoop) {
        const reach = nums[1] - nums[3];
        return Math.hypot(nums[6] + reach * 0.45 - mx, nums[1] - reach * 0.45 - my) < 1;
      }
      const mid = nums.length === 4 ? [(nums[0] + nums[2]) / 2, (nums[1] + nums[3]) / 2] : [(nums[0] + 2 * nums[2] + nums[4]) / 4, (nums[1] + 2 * nums[3] + nums[5]) / 4];
      return Math.hypot(mid[0] - mx, mid[1] - my) < 1;
    });
    if (!match) throw new Error('no SVG path for ' + ${JSON.stringify(id)});
    const nums = match.getAttribute('d').match(/-?[\\d.]+(?:e-?\\d+)?/g).map(Number);
    const [sx, sy, ex, ey] = [nums[0], nums[1], nums[nums.length - 2], nums[nums.length - 1]];
    const len = match.getTotalLength();
    const w = match.getPointAtLength(len * ${frac});
    const w2 = match.getPointAtLength(Math.min(len, len * ${frac} + 2));
    const [cdx, cdy] = [ex - sx, ey - sy];
    const clen2 = cdx * cdx + cdy * cdy;
    const ct = clen2 ? Math.max(0, Math.min(1, ((w.x - sx) * cdx + (w.y - sy) * cdy) / clen2)) : 0;
    const chordDist = Math.hypot(w.x - (sx + cdx * ct), w.y - (sy + cdy * ct));
    const ctm = match.getScreenCTM();
    const toScreen = (p) => ({ x: ctm.a * p.x + ctm.c * p.y + ctm.e, y: ctm.b * p.x + ctm.d * p.y + ctm.f });
    const s = toScreen(w), s2 = toScreen(w2);
    const d = Math.hypot(s2.x - s.x, s2.y - s.y) || 1;
    const hit = document.elementFromPoint(s.x, s.y);
    return {
      page: s,
      world: { x: w.x, y: w.y },
      normal: { x: -(s2.y - s.y) / d, y: (s2.x - s.x) / d },
      chordDist,
      hit: hit?.matches('.canvas-viewport') ? 'viewport' : (hit?.className || hit?.tagName || 'none'),
    };
  })()`);
  expect(found.hit === 'viewport', `bare stroke of ${id} at ${JSON.stringify(found.page)} hit "${found.hit}", not the bare viewport`);
  return { page: found.page, world: found.world, normal: found.normal, chordDist: found.chordDist };
}

async function menuAt(page: Page, at: Point, items: string, what: string): Promise<void> {
  await rightClickAt(page, at);
  await page.waitFor(MENU_OPEN, `the menu of ${what}`);
  const got = (await menuItems(page)).join('|');
  expect(got === items, `the menu of ${what}: ${got}, not ${items}`);
}

async function menuOf(page: Page, id: string, items: string): Promise<void> {
  await menuAt(page, await spot(page, id), items, id);
}

async function closeMenu(page: Page): Promise<void> {
  await page.press('Escape');
  await page.waitFor(MENU_CLOSED, 'the menu closed');
}

async function byMouse(page: Page, id: string, items = EXPLICIT): Promise<void> {
  await menuOf(page, id, items);
  await pickItem(page, 'Delete the link');
}

/** The Menu key or Shift+F10 on the focused dot or label, then End: the last entry. */
async function byKeys(page: Page, id: string, key: 'ContextMenu' | 'F10'): Promise<void> {
  await spot(page, id);
  await page.evaluate(`document.querySelector('${button(id)}').focus()`);
  await page.press(key, key === 'F10' ? SHIFT : 0);
  await page.waitFor(MENU_OPEN, `the menu of ${id} by ${key}`);
  await page.press('End');
  const last = await page.evaluate<string>(`document.activeElement.textContent`);
  expect(last.includes('Delete the link'), `the last entry is "${last}"`);
  await page.press('Enter');
}

/** Creates a real [[ ]] link from Gamma to Delta through the editor and store, returning its relationId. */
async function createRealInlineLink({ page, platform }: Target): Promise<string> {
  await selectNote(page, C.name);
  await page.waitFor(`!!document.querySelector('.editor-pane .ProseMirror')`, 'editor mounted for Gamma');
  await focusBodyEnd(page);
  await page.type(`[[${D.name}`);
  await pickSuggestion(page, D.name);
  await page.waitFor(`!!document.querySelector('.editor-pane .relation-chip[data-relation-id]')`, 'the real [[ ]] chip');
  const id = await page.evaluate<string>(`document.querySelector('.editor-pane .relation-chip[data-relation-id]').getAttribute('data-relation-id')`);
  await eventually(
    () => readEntity(page, platform, id),
    (row) => !!row && row.linkOrigin === 'inline' && row.hostId === C.id,
    (row) => `real inline link ${id} not stored as inline: ${JSON.stringify(row)}`,
  );
  return id;
}

async function theMenus({ page }: Target, inlineId: string): Promise<{ curvedWorld: Point; curvedNormal: Point }> {
  // Dot/label menus for explicit (unnamed & named), self-link, and real [[ ]] link.
  for (const [id, items] of [[AB, EXPLICIT], [BA, EXPLICIT], [SELF, `${PLAIN}|Delete the link`], [inlineId, PLAIN]]) {
    await menuOf(page, id, items);
    await closeMenu(page);
  }
  // Bare straight stroke (not dot/label): opens STRAIGHT's menu; 12 px beside opens the board's menu.
  const straight = await bareStroke(page, STRAIGHT, 0.2);
  await menuAt(page, straight.page, EXPLICIT, `bare straight ${STRAIGHT}`);
  expect((await outlinedLine(page)) === STRAIGHT, `bare straight outlined "${await outlinedLine(page)}", not ${STRAIGHT}`);
  await closeMenu(page);
  await menuAt(page, { x: straight.page.x + straight.normal.x * 12, y: straight.page.y + straight.normal.y * 12 }, SPACE, '12 px beside straight line');
  await closeMenu(page);

  // Bare curved parallel strokes (AB & BA): each opens its own menu; 12 px outside AB opens the board's menu.
  const ab = await bareStroke(page, AB, 0.15);
  await menuAt(page, ab.page, EXPLICIT, `bare curved ${AB}`);
  expect((await outlinedLine(page)) === AB, `bare curved AB outlined "${await outlinedLine(page)}", not ${AB}`);
  await closeMenu(page);
  const ba = await bareStroke(page, BA, 0.15);
  const sign = (ab.page.x - ba.page.x) * ab.normal.x + (ab.page.y - ba.page.y) * ab.normal.y >= 0 ? 1 : -1;
  const curvedNormal = { x: ab.normal.x * sign, y: ab.normal.y * sign };
  await menuAt(page, { x: ab.page.x + curvedNormal.x * 12, y: ab.page.y + curvedNormal.y * 12 }, SPACE, '12 px beside curved line');
  await closeMenu(page);
  await menuAt(page, ba.page, EXPLICIT, `bare curved ${BA}`);
  expect((await outlinedLine(page)) === BA, `bare curved BA outlined "${await outlinedLine(page)}", not ${BA}`);
  await closeMenu(page);

  // Bare self-link loop curve (away from its label) and bare real [[ ]] link stroke.
  const self = await bareStroke(page, SELF, 0.2);
  await menuAt(page, self.page, `${PLAIN}|Delete the link`, `bare loop ${SELF}`);
  expect((await outlinedLine(page)) === SELF, `bare loop outlined "${await outlinedLine(page)}", not ${SELF}`);
  await closeMenu(page);
  const inline = await bareStroke(page, inlineId, 0.2);
  await menuAt(page, inline.page, PLAIN, `bare inline ${inlineId}`);
  await closeMenu(page);

  // Hub spoke has no Delete the link.
  await bring(page, HUB);
  await menuOf(page, `${HUB_ID}-0`, PLAIN);
  await closeMenu(page);

  // Outer curved arc (bend = -72): press more than 6 screen px away from its straight chord (even at 25% painted zoom), with no second line near it.
  await bring(page, CURVE);
  const outer = await bareStroke(page, ARCS[0], 0.35);
  const inner = await bareStroke(page, ARCS[1], 0.35);
  expect(outer.chordDist * 0.25 > 6, `outer curve is only ${(outer.chordDist * 0.25).toFixed(1)} px from its chord at 25% zoom`);
  expect(Math.hypot(outer.world.x - inner.world.x, outer.world.y - inner.world.y) * 0.25 > 6, 'next parallel arc is within 6 screen px at 25% zoom');
  await menuAt(page, outer.page, EXPLICIT, `bare outer curve ${ARCS[0]}`);
  expect((await outlinedLine(page)) === ARCS[0], `bare outer curve outlined "${await outlinedLine(page)}", not ${ARCS[0]}`);
  await closeMenu(page);
  const outerSign = (outer.page.x - inner.page.x) * outer.normal.x + (outer.page.y - inner.page.y) * outer.normal.y >= 0 ? 1 : -1;
  const outerNormal = { x: outer.normal.x * outerSign, y: outer.normal.y * outerSign };
  await menuAt(page, { x: outer.page.x + outerNormal.x * 12, y: outer.page.y + outerNormal.y * 12 }, SPACE, '12 px beside outer curved line');
  await closeMenu(page);

  await bring(page, MAIN);
  return { curvedWorld: outer.world, curvedNormal: outerNormal };
}

async function painted(target: Target, curvedWorld: Point, curvedNormal: Point): Promise<void> {
  const { page } = target;
  await onLargeBoard(target, async () => {
    // Straight painted bare line (E2E Far link runs at x = ONE.at.x + 100 from y = 9076 to 10200, dot at 9638).
    await bring(page, ONE.at);
    await zoomTo(page, 0.25, ONE.at);
    await page.waitFor(PAINTED, 'painted board for straight line');
    const straightPt = await onPage(page, { x: ONE.at.x + 100, y: ONE.at.y + 300 });
    await menuAt(page, straightPt, EXPLICIT, 'painted bare straight line');
    expect((await outlinedLine(page)) === 'e2e-far-link', `painted straight outlined "${await outlinedLine(page)}"`);
    await closeMenu(page);
    await menuAt(page, { x: straightPt.x + 12, y: straightPt.y }, SPACE, '12 px beside painted straight line');
    await closeMenu(page);

    // Curved painted bare line (ARCS[0] at t = 0.35: > 6 screen px from its chord and from every other line at 25% zoom).
    await bring(page, CURVE);
    await zoomTo(page, 0.25, CURVE);
    await page.waitFor(PAINTED, 'painted board for curved line');
    const curvedPt = await onPage(page, curvedWorld);
    await menuAt(page, curvedPt, EXPLICIT, 'painted bare curved line');
    expect((await outlinedLine(page)) === ARCS[0], `painted curved outlined "${await outlinedLine(page)}", not ${ARCS[0]}`);
    await closeMenu(page);
    await menuAt(page, { x: curvedPt.x + curvedNormal.x * 12, y: curvedPt.y + curvedNormal.y * 12 }, SPACE, '12 px beside painted curved line');
    await closeMenu(page);
  });
  await showWhiteboard(page);
  await bring(page, MAIN);
}

async function deleteAndUndo({ page }: Target): Promise<void> {
  // Untitled link with notes deleted via its bare straight stroke: toast uses listRelationName (its annotation, not endpoints).
  const straight = await bareStroke(page, STRAIGHT, 0.2);
  await menuAt(page, straight.page, EXPLICIT, `delete bare ${STRAIGHT}`);
  await pickItem(page, 'Delete the link');
  await gone(page, STRAIGHT);
  await toastSays(page, `Deleted “${ANNOTATION}”`);
  await undo(page);
  await drawn(page, STRAIGHT);

  // A selected link, by the right button: the one pressed of the two, to the Trash, the board has the focus.
  await page.clickAt(await spot(page, AB));
  await eventually(() => inspectedId(page), (id) => id === AB, (id) => `not selected: ${id}`);
  const cards = await page.count('.board-node');
  await byMouse(page, AB);
  await gone(page, AB);
  await toastSays(page, `Deleted “${AB_NAME}”`);
  await drawn(page, BA);
  expect(await onViewport(page), 'the focus is not on the board after the delete');
  await eventually(() => inspectedId(page), (id) => id === '', (id) => `the Inspector still shows ${id}`);
  expect((await page.count('.board-node')) === cards, 'a card went with the link');
  await clickUndo(page);
  await drawn(page, AB);
  await page.evaluate(`document.querySelector('.canvas-viewport').focus()`);
  await redo(page);
  await gone(page, AB);
  await undo(page);
  await drawn(page, AB);

  // With a group: Delete right after takes nothing, so Ctrl+Z, which works at once, brings back the link.
  await select(page, C.name);
  await click(page, D.name, CTRL);
  await grouped(page, [C.name, D.name], 'a group before the delete');
  await byMouse(page, AB);
  await gone(page, AB);
  expect(await onViewport(page), 'the focus is not on the board with a group');
  await page.press('Delete');
  await undo(page);
  await drawn(page, AB);
  expect((await page.count('.board-node')) === cards, 'Delete after the delete took cards off the board');

  // By the keys: the named one, and the card's link to itself.
  await byKeys(page, BA, 'F10');
  await gone(page, BA);
  await toastSays(page, 'Deleted “F105 Named”');
  await drawn(page, AB);
  expect(await onViewport(page), 'the focus is not on the board after the keys');
  await undo(page);
  await drawn(page, BA);
  await byKeys(page, SELF, 'ContextMenu');
  await gone(page, SELF);
  await undo(page);
  await drawn(page, SELF);
}

async function trashAndFailures({ page, platform }: Target): Promise<void> {
  await byKeys(page, AB, 'ContextMenu');
  await gone(page, AB);
  await openTrash(page);
  await page.waitFor(trashHas(AB_NAME), 'the link in the Trash');
  await rightClickAt(page, await page.center('.trash-name', AB_NAME));
  await pickItem(page, 'Restore');
  await page.waitFor(`!(${trashHas(AB_NAME)})`, 'restored');
  await closeTrash(page);
  await drawn(page, AB);

  // A failed delete of BA itself (not any other write): says so, keeps the line, writes nothing, and records no undo step.
  await byMouse(page, AB);
  await gone(page, AB);
  await failDeleteOf(page, platform, BA);
  await byMouse(page, BA);
  await page.waitFor(`!!document.querySelector('.toast-error')`, 'the failed delete');
  expect(await page.evaluate<boolean>('!!window.e2eDeleteFailed'), 'the delete write itself was not the one that failed');
  await page.click('.toast-error button');
  await drawn(page, BA);
  await page.evaluate(`document.querySelector('.canvas-viewport').focus()`);
  await undo(page); // drains the queue and proves BA recorded no step: AB comes back
  await drawn(page, AB);
  expect((await readEntity(page, platform, BA))?.deletedAt === null, 'failed delete still marked BA deleted in storage');
  await redo(page);
  await gone(page, AB);
}

async function changedAndReload({ page, platform }: Target): Promise<void> {
  // Already deleted behind the board's back: must refuse (expect: 'active'), write nothing, and record no undo step.
  await markDeletedInStorage(page, platform, SELF, 12345);
  await byMouse(page, SELF, `${PLAIN}|Delete the link`);
  await page.waitFor(`!!document.querySelector('.toast-error')?.textContent.includes('no longer that line')`, 'the already-deleted refusal');
  await page.click('.toast-error button');
  await page.evaluate(`document.querySelector('.canvas-viewport').focus()`);
  await undo(page); // must undo AB (the previous step), NOT restore SELF!
  await drawn(page, AB);
  const selfStored = await readEntity(page, platform, SELF);
  expect(selfStored?.deletedAt === 12345 && selfStored?.updatedAt === 12345, `stale delete touched SELF: ${JSON.stringify(selfStored)}`);
  await redo(page);
  await gone(page, AB);

  // A third member the board hasn't heard of: the line pressed is no longer that relation.
  await writeRows(page, { entities: [], roles: [slot(BA, C.id, 'member', 2)] });
  await byMouse(page, BA);
  await page.waitFor(`!!document.querySelector('.toast-error')?.textContent.includes('no longer that line')`, 'the hub refusal');
  await page.click('.toast-error button');
  await settled(page); // drain the store's queue before reading storage
  expect((await readEntity(page, platform, BA))?.deletedAt === null, 'hub refusal still deleted BA in storage');

  await reload(page);
  await showWhiteboard(page);
  await bring(page, MAIN);
  // The relation is there still, as a hub now; the delete before it has lasted.
  await page.waitFor(`[...document.querySelectorAll('.board-node.hub')].some((n) => n.textContent.includes('F105 Named'))`, 'the hub it has become');
  await drawn(page, STRAIGHT);
  await gone(page, AB);
}

export const boardLinkDeleteFlows: Flow[] = [
  {
    id: 'F105',
    name: 'whiteboard: “Delete the link” in the menu of a drawn line, by mouse and keys, with undo, redo, the Trash, a failed delete and a reload',
    platforms: BOTH,
    async run(target) {
      const { page, platform } = target;
      const rows = seedRows(await page.evaluate<string>(VIEW_ID[platform]));
      let inlineId = '';
      await showEditor(page);
      await writeRows(page, rows);
      try {
        await reload(page);
        inlineId = await createRealInlineLink(target);
        await showWhiteboard(page);
        await bring(page, MAIN);
        let curved = { curvedWorld: { x: 0, y: 0 }, curvedNormal: { x: 0, y: -1 } };
        const steps: Array<[string, () => Promise<void>]> = [
          ['theMenus', async () => { curved = await theMenus(target, inlineId); }],
          ['painted', () => painted(target, curved.curvedWorld, curved.curvedNormal)],
          ['deleteAndUndo', () => deleteAndUndo(target)],
          ['trashAndFailures', () => trashAndFailures(target)],
          ['changedAndReload', () => changedAndReload(target)],
        ];
        for (const [name, step] of steps) {
          const started = Date.now();
          await step().catch((failure: unknown) => {
            throw new Error(`${name}: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
          });
          console.log(`      F105 ${name}: ${Date.now() - started} ms`);
        }
      } finally {
        await page.evaluate('window.e2eRestoreDelete?.()');
        await showEditor(page);
        await writeRows(
          page,
          {
            entities: [...rows.entities, ...(inlineId ? [{ id: inlineId }] : [])],
            roles: [...rows.roles, slot(BA, C.id, 'member', 2)],
            placements: rows.placements,
          },
          true,
        );
        await reload(page);
      }
    },
  },
];
