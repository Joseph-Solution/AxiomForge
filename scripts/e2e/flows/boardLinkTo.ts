// "Link to…" on the whiteboard: chooser, checked write, undo/redo, painted board (F102; decision #153).

import { VIEW_ID } from '../boardRows';
import { CTRL, SHIFT, sleep, type Page } from '../cdp';
import type { Target } from '../targets';
import { ONE, PAINTED, TWO, bring, middleOf, onLargeBoard, paintedAt, zoomTo } from './farBoard';
import { redo, undo } from './boardGroup';
import { click, grouped, node, select } from './boardSelect';
import { BOTH, MENU_CLOSED, MENU_OPEN, SAVE_MS, eventually, expect, holdWrites, listHas, listLacks, menuItems, reload, rightClickAt, showEditor, showWhiteboard, writeRows, type Flow } from './helpers';

type Point = { x: number; y: number };

const ORIGIN = { x: -12000, y: 6000 };
const at = (x: number, y: number) => ({ x: ORIGIN.x + x, y: ORIGIN.y + y });

const A = { id: 'e2e-f102-a', name: 'F102 Alpha', pos: at(0, 0) };
const B = { id: 'e2e-f102-b', name: 'F102 Beta', pos: at(280, 0) };
const FAR = { id: 'e2e-f102-far', name: 'F102 Out of view', pos: at(5200, 0) };
const DUP1 = { id: 'e2e-f102-d1', name: 'F102 Twin', body: 'First twin preview', pos: at(0, 140) };
const DUP2 = { id: 'e2e-f102-d2', name: 'F102 Twin', body: 'Second twin preview', pos: at(280, 140) };
const UNTITLED = { id: 'e2e-f102-u', name: 'F102 Untitled line', pos: at(0, 280) };
const LONG = { id: 'e2e-f102-long', name: 'F102 Very Long Card Name That Should Ellipsize Cleanly Inside The Chooser', pos: at(280, 280) };
const HUB = { id: 'e2e-f102-hub', name: 'F102 Hub', pos: at(560, 0) };

const PICKER_INPUT = '.link-picker .move-picker-search';
const PICKER_OPEN = `!!document.querySelector('${PICKER_INPUT}')`;
const PICKER_CLOSED = `!document.querySelector('${PICKER_INPUT}')`;
const VIEWPORT = '.canvas-viewport';

const edgeCount = (page: Page) => page.count('.canvas-edges path');
const toastText = (page: Page) => page.evaluate<string>(`document.querySelector('.toast:not(.toast-error) span')?.textContent ?? ''`);
const errorText = (page: Page) => page.evaluate<string>(`document.querySelector('.toast-error span')?.textContent ?? ''`);
const inspectedPlaceholder = (page: Page) => page.evaluate<string>(`document.querySelector('.inspector-editor .title-input')?.getAttribute('placeholder') ?? ''`);
const inspectedTitle = (page: Page) => page.evaluate<string>(`document.querySelector('.inspector-editor .title-input')?.value ?? ''`);
const inspectedName = (page: Page) => page.evaluate<string>(`document.querySelector('.inspected-name')?.textContent.replace(' ↗', '') ?? ''`);
const inspectedId = (page: Page) => page.evaluate<string>(`document.querySelector('.inspector-details code')?.textContent ?? ''`);
const activeBoardId = (page: Page) => page.evaluate<string | null>(`document.activeElement?.getAttribute?.('data-board-id') ?? null`);
const activeIsViewport = (page: Page) => page.evaluate<boolean>(`!!document.activeElement?.matches('${VIEWPORT}')`);

/** Center of a card, verifying elementFromPoint lands on that card before pressing. */
async function cardHit(page: Page, name: string): Promise<Point> {
  const spot = await page.center(node(name));
  const hit = await page.evaluate<string | null>(`document.elementFromPoint(${spot.x}, ${spot.y})?.closest('.board-node')?.getAttribute('aria-label') ?? null`);
  expect(hit === name, `press for "${name}" would land on ${JSON.stringify(hit)}`);
  return spot;
}

/** Right-clicks a card (checked by elementFromPoint), picks "Link to…", and waits for the chooser input focus. */
async function openLinkToByMouse(page: Page, name: string): Promise<void> {
  await rightClickAt(page, await cardHit(page, name));
  await page.click('.block-menu button', 'Link to…');
  await page.waitFor(`${PICKER_OPEN} && document.activeElement?.matches('${PICKER_INPUT}')`, `Link to… chooser for "${name}"`);
}

async function whileHeld({ page, platform }: Target, check: (letGo: (refuse?: boolean) => Promise<void>) => Promise<void>): Promise<void> {
  await sleep(SAVE_MS);
  const letGo = await holdWrites(page, platform);
  await check(letGo).catch(async (failure: unknown) => {
    await page.evaluate('window.e2eLetGo?.(false)');
    throw failure;
  });
}

function seedRows(viewId: string) {
  const entity = (id: string, atTs: number, extra: object) => ({
    id, kind: 'note', title: null, parentId: null, content: '', props: {}, linkOrigin: null,
    createdAt: atTs, updatedAt: atTs, deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], ...extra,
  });
  const notes = [
    { ...A, title: A.name, plainText: '' },
    { ...B, title: B.name, plainText: '' },
    { ...FAR, title: FAR.name, plainText: '' },
    { ...DUP1, title: DUP1.name, plainText: DUP1.body },
    { ...DUP2, title: DUP2.name, plainText: DUP2.body },
    { ...UNTITLED, title: null, plainText: UNTITLED.name },
    { ...LONG, title: LONG.name, plainText: '' },
  ];
  const entities: Array<Record<string, unknown> & { id: string }> = notes.map((n, i) =>
    entity(n.id, 100 + i, { title: n.title, plainText: n.plainText }),
  );
  entities.push(entity(HUB.id, 200, { kind: 'relation', title: HUB.name, linkOrigin: 'explicit' }));
  const summaries = notes.map((n, i) => ({
    id: n.id, kind: 'note', title: n.title, firstLine: n.title ? '' : n.plainText, updatedAt: 100 + i, deleted: false, inline: false,
  }));
  summaries.push({ id: HUB.id, kind: 'relation', title: HUB.name, firstLine: '', updatedAt: 200, deleted: false, inline: false });
  const placements = [...notes, HUB].map((n) => ({
    viewId, entityId: n.id, x: n.pos.x, y: n.pos.y, width: null, height: null, styleJson: '{}',
  }));
  return { entities, summaries, roles: [] as Array<{ id: string; relationId: string }>, placements };
}

/** Collect every relation id created during F102 so cleanup leaves the profile clean. */
const createdRelIds = new Set<string>();
async function rememberInspected(page: Page): Promise<string> {
  const id = await inspectedId(page);
  if (id) createdRelIds.add(id);
  return id;
}

async function mouseAndKeys(target: Target): Promise<void> {
  const { page } = target;
  // Hub menu does NOT have "Link to…".
  await rightClickAt(page, await cardHit(page, HUB.name));
  const hubItems = await menuItems(page);
  expect(!hubItems.includes('Link to…'), `hub menu should not offer Link to…: ${hubItems.join('|')}`);
  await page.press('Escape');
  await page.waitFor(MENU_CLOSED, 'hub menu closed');

  // Card menu has "Link to…": open by right-click, inspect choices, test key isolation and Escape focus return.
  await openLinkToByMouse(page, A.name);
  const info = await page.evaluate<{ names: string[]; hints: string[]; overflows: boolean }>(`(() => {
    const opts = [...document.querySelectorAll('#link-picker-choices [role="option"]')];
    const menu = document.querySelector('.block-menu');
    return {
      names: opts.map((o) => o.querySelector('.block-menu-title').textContent),
      hints: opts.map((o) => o.querySelector('.link-picker-hint')?.textContent ?? '').filter(Boolean),
      overflows: menu.scrollWidth > menu.clientWidth + 2,
    };
  })()`);
  expect(!info.names.includes(A.name), `chooser offered source card itself: ${info.names.join(', ')}`);
  expect(!info.names.includes(HUB.name), `chooser offered hub: ${info.names.join(', ')}`);
  expect(info.names.includes(FAR.name), `chooser missed out-of-view card: ${info.names.join(', ')}`);
  expect(info.names.includes(UNTITLED.name), `chooser missed untitled note: ${info.names.join(', ')}`);
  expect(info.names.filter((n) => n === DUP1.name).length === 2, `chooser did not show both twins: ${info.names.join(', ')}`);
  expect(info.hints.includes(DUP1.body) && info.hints.includes(DUP2.body), `duplicate hints missing: ${info.hints.join(', ')}`);
  expect(!info.overflows, 'very long card name overflowed the chooser width');

  // Keys typed in the chooser never reach the board (Ctrl+A, Space, Delete, Ctrl+Z, arrows).
  const cardsBefore = await page.count('.board-node');
  await page.type(B.name);
  // IME composing Enter: chooser leaves it to the IME (not defaultPrevented), stays open, and stops propagation.
  const ime = await page.evaluate<{ prevented: boolean; reachedBoard: boolean }>(`(() => {
    let reachedBoard = false;
    const vp = document.querySelector('${VIEWPORT}');
    const onBoard = () => { reachedBoard = true; };
    vp.addEventListener('keydown', onBoard);
    const e = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
    document.querySelector('${PICKER_INPUT}').dispatchEvent(e);
    vp.removeEventListener('keydown', onBoard);
    return { prevented: e.defaultPrevented, reachedBoard };
  })()`);
  expect(!ime.prevented && !ime.reachedBoard, `composing Enter mishandled: ${JSON.stringify(ime)}`);
  expect(await page.evaluate<boolean>(PICKER_OPEN), 'composing Enter closed the chooser');

  await page.press('a', CTRL);
  expect((await page.evaluate<string>(`document.querySelector('.inspector-pane [role="status"]').textContent`)) === '', 'Ctrl+A in chooser selected board cards');
  await page.press('Backspace');
  await page.type(' ');
  await page.press('Delete');
  await page.press('z', CTRL);
  await page.press('ArrowDown');
  await page.press('ArrowUp');
  expect((await page.count('.board-node')) === cardsBefore, 'keys in chooser removed a card from the board');

  // Clicking the chooser heading leaves focus in the field so Escape still closes and returns focus to card A.
  const heading = await page.center('.link-picker .folder-picker-title');
  const headingHit = await page.evaluate<boolean>(`!!document.elementFromPoint(${heading.x}, ${heading.y})?.closest('.folder-picker-title')`);
  expect(headingHit, 'heading click would not land on chooser title');
  await page.clickAt(heading);
  expect(await page.evaluate<boolean>(`!!document.activeElement?.matches('${PICKER_INPUT}')`), 'clicking chooser heading took focus from its field');
  await page.press('Escape');
  await page.waitFor(PICKER_CLOSED, 'chooser closed by Escape');
  expect((await activeBoardId(page)) === A.id, `Escape did not return focus to card A: ${await activeBoardId(page)}`);

  // Keyboard alone: Shift+F10 on focused card A -> arrows -> Enter -> type out-of-view card -> Enter twice!
  const edgesBefore = await edgeCount(page);
  await page.press('F10', SHIFT);
  await page.waitFor(MENU_OPEN, 'Shift+F10 opened card menu');
  await page.press('ArrowDown');
  await page.press('ArrowDown');
  await page.press('Enter');
  await page.waitFor(`${PICKER_OPEN} && document.activeElement?.matches('${PICKER_INPUT}')`, 'Shift+F10 opened Link to… chooser');
  await page.type(FAR.name);
  // Double Enter in the same tick must fire only one pick: watch .toasts for any second-pick "already linked" message.
  await page.evaluate(`(() => {
    window.__f102Toasts = [];
    const box = document.querySelector('.toasts');
    const seen = () => { for (const el of box.querySelectorAll('.toast span')) window.__f102Toasts.push(el.textContent); };
    window.__f102ToastObs = new MutationObserver(seen);
    window.__f102ToastObs.observe(box, { childList: true, subtree: true, characterData: true });
  })()`);
  try {
    await page.evaluate(`(() => {
      const input = document.querySelector('${PICKER_INPUT}');
      for (let i = 0; i < 2; i++) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    await page.waitFor(PICKER_CLOSED, 'Enter closed chooser');
    expect((await activeBoardId(page)) === A.id, `Enter did not return focus to card A: ${await activeBoardId(page)}`);
    await eventually(() => inspectedPlaceholder(page), (p) => p === `${A.name} → ${FAR.name}`, (p) => `Inspector placeholder: "${p}"`);
    await sleep(150);
    const toasts = await page.evaluate<string[]>('window.__f102Toasts');
    expect(toasts.length === 0, `double Enter triggered a second pick (toasts: ${JSON.stringify(toasts)})`);
  } finally {
    await page.evaluate(`window.__f102ToastObs?.disconnect(); delete window.__f102ToastObs; delete window.__f102Toasts;`);
  }
  expect((await inspectedTitle(page)) === '', 'drawn link wrote a title into the store');
  await rememberInspected(page);
  await eventually(() => edgeCount(page), (n) => n === edgesBefore + 1, (n) => `expected 1 new edge (double Enter), got ${n - edgesBefore}`);
  // Unnamed drawn link stays out of All and appears in Relations.
  await page.waitFor(listLacks(`${A.name} → ${FAR.name}`), 'unnamed link stayed out of All');
  await page.click('[aria-label="Filter by kind"] button', 'Relations');
  await page.waitFor(listHas(`${A.name} → ${FAR.name}`), 'unnamed link shown in Relations');
  await page.click('[aria-label="Filter by kind"] button', 'All');

  // Click outside closes chooser without creating a link.
  await click(page, A.name);
  await page.press('ContextMenu');
  await page.waitFor(MENU_OPEN, 'Menu key opened card menu');
  await page.click('.block-menu button', 'Link to…');
  await page.waitFor(PICKER_OPEN, 'Menu key opened chooser');
  const bareSpot = await page.evaluate<Point>(`(() => {
    const r = document.querySelector('${VIEWPORT}').getBoundingClientRect();
    return { x: Math.round(r.right - 24), y: Math.round(r.bottom - 24) };
  })()`);
  const bareHit = await page.evaluate<boolean>(`!document.elementFromPoint(${bareSpot.x}, ${bareSpot.y})?.closest('.block-menu, .board-node')`);
  expect(bareHit, 'outside-click target landed on a menu or card');
  await page.clickAt(bareSpot);
  await page.waitFor(PICKER_CLOSED, 'click outside closed chooser');
  expect((await edgeCount(page)) === edgesBefore + 1, 'click outside created a link');
}

async function alreadyLinkedAndDirections(target: Target): Promise<void> {
  const { page } = target;
  // Link A -> B.
  const beforeAB = await edgeCount(page);
  await openLinkToByMouse(page, A.name);
  await page.type(B.name);
  await page.press('Enter');
  await eventually(() => inspectedPlaceholder(page), (p) => p === `${A.name} → ${B.name}`, (p) => `A → B Inspector: "${p}"`);
  const abId = await rememberInspected(page);
  await eventually(() => edgeCount(page), (n) => n === beforeAB + 1, (n) => `A → B edge count: ${n}`);

  // Group menu has NO "Link to…", and linking a card outside the group ends the group.
  await select(page, A.name);
  await click(page, B.name, CTRL);
  await grouped(page, [A.name, B.name], 'group before Link to…');
  await rightClickAt(page, await cardHit(page, A.name));
  const grpItems = await menuItems(page);
  expect(!grpItems.includes('Link to…'), `group menu offered Link to…: ${grpItems.join('|')}`);
  await page.press('Escape');
  await page.waitFor(MENU_CLOSED, 'group menu closed');

  await openLinkToByMouse(page, UNTITLED.name);
  await page.type(B.name);
  await page.press('Enter');
  await eventually(() => inspectedPlaceholder(page), (p) => p === `${UNTITLED.name} → ${B.name}`, (p) => `Untitled → B Inspector: "${p}"`);
  await rememberInspected(page);
  expect((await page.evaluate<string>(`document.querySelector('.inspector-pane [role="status"]').textContent`)) === '', 'choosing Link to… did not end the group');

  // Already linked: A -> B again selects existing A -> B, shows short toast, adds no edge, makes no undo step.
  const beforeDup = await edgeCount(page);
  await openLinkToByMouse(page, A.name);
  await page.type(B.name);
  await page.press('Enter');
  await eventually(() => inspectedId(page), (id) => id === abId, (id) => `already linked did not select existing link: ${id} vs ${abId}`);
  await eventually(() => toastText(page), (t) => t.includes('already linked'), (t) => `already-linked toast missing: "${t}"`);
  expect((await edgeCount(page)) === beforeDup, 'already linked created a duplicate edge');
  // Ctrl+Z undoes UNTITLED → B (the previous real step), NOT A → B!
  await undo(page);
  await eventually(() => edgeCount(page), (n) => n === beforeDup - 1, (n) => `Ctrl+Z after already-linked: ${n}`);
  // Already-linked pick right after undo must NOT empty Redo!
  await openLinkToByMouse(page, A.name);
  await page.type(B.name);
  await page.press('Enter');
  await eventually(() => toastText(page), (t) => t.includes('already linked'), (t) => `second already-linked toast missing: "${t}"`);
  await eventually(() => inspectedId(page), (id) => id === abId, (id) => `A → B was undone instead of UNTITLED → B: ${id}`);
  await redo(page);
  await eventually(() => edgeCount(page), (n) => n === beforeDup, (n) => `already-linked pick cleared Redo: ${n}`);
  await undo(page);
  await eventually(() => edgeCount(page), (n) => n === beforeDup - 1, (n) => `re-undo UNTITLED → B: ${n}`);

  // Line menu does NOT offer "Link to…".
  const dot = await page.evaluate<Point | null>(`(() => {
    const el = document.querySelector('.edge-label button');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  expect(dot !== null, 'no edge dot found');
  await rightClickAt(page, dot!);
  expect(!(await menuItems(page)).includes('Link to…'), 'line menu offered Link to…');
  await page.press('Escape');
  await page.waitFor(MENU_CLOSED, 'line menu closed');

  // Reverse direction B -> A creates a second parallel line beside A -> B.
  const beforeRev = await edgeCount(page);
  await openLinkToByMouse(page, B.name);
  await page.type(A.name);
  await page.press('Enter');
  await eventually(() => inspectedPlaceholder(page), (p) => p === `${B.name} → ${A.name}`, (p) => `B → A Inspector: "${p}"`);
  await rememberInspected(page);
  await eventually(() => edgeCount(page), (n) => n === beforeRev + 1, (n) => `B → A parallel edge count: ${n}`);
}

async function heldFailedAndUndo(target: Target): Promise<void> {
  const { page } = target;
  // 1. Held write + Ctrl+Z before write lands -> undone cleanly once write finishes.
  const beforeHeldUndo = await edgeCount(page);
  await whileHeld(target, async (letGo) => {
    await openLinkToByMouse(page, A.name);
    await page.type(UNTITLED.name);
    await page.press('Enter');
    await page.waitFor(PICKER_CLOSED, 'chooser closed while write held');
    expect((await edgeCount(page)) === beforeHeldUndo, 'write was not held');
    await undo(page); // pressed before write lands!
    await letGo();
  });
  await sleep(400);
  expect((await edgeCount(page)) === beforeHeldUndo, `Ctrl+Z before write landed left an edge: ${await edgeCount(page)}`);

  // 2. Held write: second link queued + user selects another card before write lands -> both land, user's selection stays!
  const beforeQueued = await edgeCount(page);
  await whileHeld(target, async (letGo) => {
    await openLinkToByMouse(page, A.name);
    await page.type('F102 Very Long');
    await page.press('Enter');
    await openLinkToByMouse(page, B.name);
    await page.type('F102 Very Long');
    await page.press('Enter');
    // Select DUP2 before writes land: DUP2 must stay selected!
    await click(page, DUP2.name);
    await letGo();
  });
  await eventually(() => edgeCount(page), (n) => n === beforeQueued + 2, (n) => `queued writes landed ${n - beforeQueued} of 2 edges`);
  await eventually(() => inspectedName(page), (n) => n === DUP2.name, (n) => `selection changed away from user's pick: "${n}"`);

  // 2b. Group chosen while link is being saved stays selected; repeated Enter on focused card does nothing.
  const beforeGroupKeep = await edgeCount(page);
  await whileHeld(target, async (letGo) => {
    await openLinkToByMouse(page, A.name);
    await page.type(DUP1.name);
    await page.press('Enter');
    await page.waitFor(PICKER_CLOSED, 'chooser closed while write held for group test');
    await page.evaluate(`document.querySelector('${VIEWPORT}').focus()`);
    await page.press('a', CTRL);
    await eventually(() => page.evaluate<string>(`document.querySelector('.inspector-pane [role="status"]').textContent`), (t) => t.includes('selected'), () => 'Ctrl+A did not form group while link write held');
    await letGo();
  });
  await eventually(() => edgeCount(page), (n) => n === beforeGroupKeep + 1, (n) => `link write did not land during group keep test: ${n}`);
  await sleep(150);
  const groupStatus = await page.evaluate<string>(`document.querySelector('.inspector-pane [role="status"]').textContent`);
  expect(groupStatus.includes('selected'), `landing link cleared group selected meanwhile: "${groupStatus}"`);
  await page.press('Escape'); // end group
  await undo(page); // remove A -> DUP1 so counts stay clean
  await eventually(() => edgeCount(page), (n) => n === beforeGroupKeep, (n) => `undo A -> DUP1: ${n}`);

  // Repeated Enter on the card after picking with Enter must not steal the Inspector back.
  await click(page, A.name);
  await whileHeld(target, async (letGo) => {
    await page.press('F10', SHIFT);
    await page.waitFor(MENU_OPEN, 'Shift+F10 opened card menu for repeat-Enter test');
    await page.press('ArrowDown');
    await page.press('ArrowDown');
    await page.press('Enter');
    await page.waitFor(`${PICKER_OPEN} && document.activeElement?.matches('${PICKER_INPUT}')`, 'chooser for repeat-Enter test');
    await page.type(DUP1.name);
    await page.press('Enter');
    await page.waitFor(PICKER_CLOSED, 'chooser closed for repeat-Enter test');
    expect((await activeBoardId(page)) === A.id, `focus did not return to card A before repeat Enter: ${await activeBoardId(page)}`);
    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))`);
    await letGo();
  });
  await eventually(() => inspectedPlaceholder(page), (p) => p === `${A.name} → ${DUP1.name}`, (p) => `repeated Enter on card stole Inspector: "${p}"`);
  await undo(page);
  await eventually(() => edgeCount(page), (n) => n === beforeGroupKeep, (n) => `undo repeat-Enter link: ${n}`);

  // 3. Failed write: error shows, no line, no undo step (Ctrl+Z undoes B -> LONG instead).
  const beforeFail = await edgeCount(page);
  await whileHeld(target, async (letGo) => {
    await openLinkToByMouse(page, A.name);
    await page.type(UNTITLED.name);
    await page.press('Enter');
    await letGo(true);
  });
  await eventually(() => errorText(page), (e) => e.length > 0, () => 'failed link write showed no error');
  await page.click('.toast-error button');
  expect((await edgeCount(page)) === beforeFail, 'failed write added an edge');

  // 4. Undo, Redo, Reload.
  await undo(page); // undoes B -> LONG (the last real step before the failed write!)
  await eventually(() => edgeCount(page), (n) => n === beforeFail - 1, (n) => `Undo after failed write: ${n}`);
  await redo(page);
  await eventually(() => edgeCount(page), (n) => n === beforeFail, (n) => `Redo did not restore link: ${n}`);
  await reload(page);
  await showWhiteboard(page);
  await bring(page, { x: ORIGIN.x + 280, y: ORIGIN.y + 140 });
  await eventually(() => edgeCount(page), (n) => n === beforeFail, (n) => `Reload lost drawn links: ${n} vs ${beforeFail}`);
}

async function painted(target: Target): Promise<void> {
  const { page } = target;
  // Bring ONE into view and zoom out until painted.
  await bring(page, ONE.at);
  await zoomTo(page, 0.25, ONE.at);
  await eventually(() => page.evaluate<boolean>(PAINTED), (p) => p, () => 'board did not enter painted mode');
  const onePt = await middleOf(page, ONE.at);
  expect(!(await paintedAt(page, onePt)).endsWith(',0'), 'painted card ONE is not at its expected coordinates');

  // Right-click painted card ONE -> Link to… -> Escape focuses board itself (no card element).
  const started = Date.now();
  await rightClickAt(page, onePt);
  await page.click('.block-menu button', 'Link to…');
  await page.waitFor(`${PICKER_OPEN} && document.activeElement?.matches('${PICKER_INPUT}')`, 'Link to… on painted board');
  expect(Date.now() - started < 1500, `Link to… took ${Date.now() - started} ms on 252-card painted board`);
  await page.press('Escape');
  await page.waitFor(PICKER_CLOSED, 'Escape closed painted chooser');
  expect(await activeIsViewport(page), 'Escape on painted board did not return focus to the board viewport');

  // Already linked on painted board: ONE -> TWO already has E2E Far link!
  await rightClickAt(page, onePt);
  await page.click('.block-menu button', 'Link to…');
  await page.waitFor(PICKER_OPEN, 'painted chooser for already-linked');
  await page.type(TWO.name);
  await page.press('Enter');
  await eventually(() => toastText(page), (t) => t.includes('already linked'), (t) => `painted already-linked toast: "${t}"`);
  expect(await activeIsViewport(page), 'picking on painted board did not return focus to the board viewport');

  // New link on painted board: ONE -> E2E Far card 0, then Ctrl+Z undoes it cleanly.
  await rightClickAt(page, onePt);
  await page.click('.block-menu button', 'Link to…');
  await page.waitFor(PICKER_OPEN, 'painted chooser for new link');
  await page.type('E2E Far card 0');
  await page.press('Enter');
  await eventually(() => inspectedPlaceholder(page), (p) => p === `${ONE.name} → E2E Far card 0`, (p) => `painted new link Inspector: "${p}"`);
  await undo(page);
  await eventually(() => inspectedPlaceholder(page), (p) => p !== `${ONE.name} → E2E Far card 0`, () => 'Ctrl+Z did not undo painted link');
}

export const boardLinkToFlows: Flow[] = [
  {
    id: 'F102',
    name: 'whiteboard: “Link to…” creates checked links by mouse and keyboard, handles duplicates, held/failed writes, undo/redo, reload and painted boards',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page, platform } = target;
      createdRelIds.clear();
      const viewId = await page.evaluate<string>(VIEW_ID[platform]);
      const rows = seedRows(viewId);
      await showEditor(page);
      await writeRows(page, rows);
      try {
        await reload(page);
        await showWhiteboard(page);
        await bring(page, { x: ORIGIN.x + 280, y: ORIGIN.y + 140 });
        for (const part of [mouseAndKeys, alreadyLinkedAndDirections, heldFailedAndUndo]) {
          const started = Date.now();
          await part(target).catch((failure: unknown) => {
            throw new Error(`${part.name}: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
          });
          console.log(`      F102 ${part.name}: ${Date.now() - started} ms`);
        }
        await onLargeBoard(target, () => painted(target));
      } finally {
        await showEditor(page);
        const rels = [...createdRelIds].map((id) => ({ id }));
        await writeRows(page, { entities: [...rows.entities, ...rels], roles: [], placements: rows.placements }, true);
        await reload(page);
      }
    },
  },
];
