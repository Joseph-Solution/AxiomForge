// "Delete the link" in the menu of a line on the whiteboard (F105; decision #155).

import { VIEW_ID } from '../boardRows';
import { CTRL, SHIFT, type Page } from '../cdp';
import type { Target } from '../targets';
import { redo, undo } from './boardGroup';
import { click, grouped, select } from './boardSelect';
import { bring } from './farBoard';
import { BOTH, MENU_CLOSED, MENU_OPEN, clickUndo, closeTrash, eventually, expect, holdWrites, menuItems, openTrash, pickItem, reload, rightClickAt, showEditor, showWhiteboard, trashHas, writeRows, type Flow } from './helpers';

const ORIGIN = { x: -12000, y: 9000 };
const card = (key: string, name: string, x: number, y: number) => ({ id: `e2e-f105-${key}`, name: `F105 ${name}`, pos: { x: ORIGIN.x + x, y: ORIGIN.y + y } });
const A = card('a', 'Alpha', 0, 0);
const B = card('b', 'Beta', 300, 0);
const C = card('c', 'Gamma', 0, 220);
const D = card('d', 'Delta', 300, 220);
const E = card('e', 'Echo', 1500, 0);
const F = card('f', 'Foxtrot', 1760, 0);
const G = card('g', 'Golf', 1630, 260);
const CARDS = [A, B, C, D, E, F, G];
const MAIN = { x: ORIGIN.x + 250, y: ORIGIN.y + 150 };
const HUB = { x: ORIGIN.x + 1730, y: ORIGIN.y + 150 };

const AB = 'e2e-f105-ab'; // drawn, no name
const BA = 'e2e-f105-ba'; // beside it, with a name
const CD = 'e2e-f105-cd'; // lives in a text
const SELF = 'e2e-f105-self';
const HUB_ID = 'e2e-f105-hub';
const AB_NAME = `${A.name} → ${B.name}`;

const PLAIN = 'Show in the Inspector|Open';
const EXPLICIT = `${PLAIN}|Show as a hub card|Delete the link`;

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
  const links = [
    link(AB, A.id, B.id),
    link(BA, B.id, A.id, { title: 'F105 Named' }),
    link(CD, C.id, D.id, { linkOrigin: 'inline' }),
    link(SELF, C.id, C.id, { title: 'F105 Self' }),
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

/** Where to press a line's dot or label, checked to be that line's. */
async function spot(page: Page, id: string): Promise<{ x: number; y: number }> {
  await drawn(page, id);
  const at = await page.center(button(id));
  const hit = await page.evaluate<string>(`document.elementFromPoint(${at.x}, ${at.y})?.closest('[data-board-id]')?.dataset.boardId ?? ''`);
  expect(hit === id, `a press for ${id} at ${JSON.stringify(at)} would land on "${hit}"`);
  return at;
}

async function menuOf(page: Page, id: string, items: string): Promise<void> {
  await rightClickAt(page, await spot(page, id));
  await page.waitFor(MENU_OPEN, `the menu of ${id}`);
  const got = (await menuItems(page)).join('|');
  expect(got === items, `the menu of ${id}: ${got}, not ${items}`);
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

async function theMenus({ page }: Target): Promise<void> {
  for (const [id, items] of [[AB, EXPLICIT], [BA, EXPLICIT], [SELF, `${PLAIN}|Delete the link`], [CD, PLAIN]]) {
    await menuOf(page, id, items);
    await closeMenu(page);
  }
  await bring(page, HUB);
  await menuOf(page, `${HUB_ID}-0`, PLAIN);
  await closeMenu(page);
  await bring(page, MAIN);
}

async function deleteAndUndo({ page }: Target): Promise<void> {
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

  // A failed delete says so, keeps the line, and is no undo step: Ctrl+Z brings back the one before.
  await byMouse(page, AB);
  await gone(page, AB);
  const letGo = await holdWrites(page, platform);
  await byMouse(page, BA);
  await letGo(true);
  await page.waitFor(`!!document.querySelector('.toast-error')`, 'the failed delete');
  await page.click('.toast-error button');
  await drawn(page, BA);
  await page.evaluate(`document.querySelector('.canvas-viewport').focus()`);
  await undo(page);
  await drawn(page, AB);
  await redo(page);
  await gone(page, AB);
}

async function changedAndReload({ page }: Target): Promise<void> {
  // A third member the board hasn't heard of: the line pressed is no longer that relation.
  await writeRows(page, { entities: [], roles: [slot(BA, C.id, 'member', 2)] });
  await byMouse(page, BA);
  await page.waitFor(`!!document.querySelector('.toast-error')?.textContent.includes('no longer that line')`, 'the refusal');
  await page.click('.toast-error button');
  await reload(page);
  await showWhiteboard(page);
  await bring(page, MAIN);
  // The relation is there still, as a hub now; the delete before it has lasted.
  await page.waitFor(`[...document.querySelectorAll('.board-node.hub')].some((n) => n.textContent.includes('F105 Named'))`, 'the hub it has become');
  await drawn(page, SELF);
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
      await showEditor(page);
      await writeRows(page, rows);
      try {
        await reload(page);
        await showWhiteboard(page);
        await bring(page, MAIN);
        for (const part of [theMenus, deleteAndUndo, trashAndFailures, changedAndReload]) {
          const started = Date.now();
          await part(target).catch((failure: unknown) => {
            throw new Error(`${part.name}: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
          });
          console.log(`      F105 ${part.name}: ${Date.now() - started} ms`);
        }
      } finally {
        await page.evaluate('window.e2eLetGo?.(false)');
        await showEditor(page);
        await writeRows(page, { entities: rows.entities, roles: [...rows.roles, slot(BA, C.id, 'member', 2)], placements: rows.placements }, true);
        await reload(page);
      }
    },
  },
];
