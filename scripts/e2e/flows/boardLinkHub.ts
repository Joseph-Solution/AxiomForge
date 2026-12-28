// The link handle of a card let go on a relation's hub: the note joins that relation (F104; decision #156).

import { VIEW_ID } from '../boardRows';
import { CTRL, sleep, type Page } from '../cdp';
import type { Target } from '../targets';
import { bring, onLargeBoard, PAINTED, TWO, middleOf, zoomTo } from './farBoard';
import { redo, undo } from './boardGroup';
import { centre, handleAt, inspected as linkName, marked, move, pull, rectOf, settled, up } from './boardLinkDrag';
import { click, grouped, node, placeOf, select } from './boardSelect';
import { BOTH, WRITE_FAILED, eventually, expect, holdWrites, reload, showEditor, showWhiteboard, writeRows, type Flow } from './helpers';

type Point = { x: number; y: number };

const ORIGIN = { x: -16000, y: 12000 };
const at = (x: number, y: number) => ({ x: ORIGIN.x + x, y: ORIGIN.y + y });
const MIDDLE = at(200, 290);
const ZOOM = 0.6;

const id = (key: string) => `e2e-f104-${key}`;
const name = (key: string) => `F104 ${key}`;
const [HUB, AUTO, HIDDEN, FAR] = [name('hub'), name('auto'), name('rest'), name('far')];
const CARDS: Record<string, Point> = {
  n1: at(0, 0), n2: at(260, 0), n3: at(0, 100), n4: at(260, 100),
  m1: at(0, 450), m2: at(260, 450), m3: at(130, 580),
  // On the large board, under the top left corner of the hub `far`.
  corner: { x: TWO.at.x + 240, y: TWO.at.y - 50 },
};
/** Members that are not on the board: the hub `rest` says "+2 hidden". */
const OFF_BOARD = ['x1', 'x2'];
const RELATIONS: Array<{ key: string; pos?: Point; members: Array<[string, string]> }> = [
  { key: 'hub', pos: at(20, 260), members: [['m1', 'cause'], ['m2', 'effect']] },
  { key: 'rest', pos: at(250, 260), members: [['m3', 'member'], ['x1', 'member'], ['x2', 'member']] },
  { key: 'auto', members: [['m1', 'member'], ['m2', 'member'], ['m3', 'member']] },
  // Beside the second card of the large board (farBoard.ts), for the painted part.
  { key: 'far', pos: { x: TWO.at.x + 420, y: TWO.at.y }, members: [['m1', 'member'], ['m2', 'member']] },
];
const BASE = ['m1:cause', 'm2:effect'];

/** Every stored slot of a relation with a fixture's member, those with generated ids too. */
const storedSlots = (page: Page) =>
  page.evaluate<Array<{ id: string; relationId: string; targetId: string; roleName: string; sortOrder: number }>>(`(async () => {
    let roles;
    if (window.__TAURI_INTERNALS__) {
      const reply = JSON.parse(await window.__TAURI_INTERNALS__.invoke('store_call', { request: JSON.stringify({ op: 'readAll' }) }));
      if (!reply.ok) throw new Error(JSON.stringify(reply));
      roles = reply.data.roles;
    } else {
      const open = indexedDB.open('axiomforge');
      const db = await new Promise((resolve, reject) => { open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
      const read = db.transaction('roles').objectStore('roles').getAll();
      roles = await new Promise((resolve, reject) => { read.onsuccess = () => resolve(read.result); read.onerror = () => reject(read.error); });
      db.close();
    }
    const ours = new Set(roles.filter((r) => r.targetId.startsWith('e2e-f104-')).map((r) => r.relationId));
    return roles.filter((r) => ours.has(r.relationId));
  })()`);
/** The stored slots of a relation, as "member:role" in their order. */
const slots = async (page: Page, key: string) =>
  (await storedSlots(page)).filter((r) => r.relationId === id(key)).sort((a, b) => a.sortOrder - b.sortOrder).map((r) => `${r.targetId.replace('e2e-f104-', '')}:${r.roleName}`);
/** A stored entity, whole. */
const stored = (page: Page, entity: string) =>
  page.evaluate<string>(`(async () => {
    // \`settled\` pins a row of the list and undoes it, which may be this one.
    const unpinned = (key, value) => (key === 'pinnedAt' && value === null ? undefined : value);
    if (window.__TAURI_INTERNALS__) {
      const reply = JSON.parse(await window.__TAURI_INTERNALS__.invoke('store_call', { request: JSON.stringify({ op: 'getEntities', ids: [${JSON.stringify(entity)}] }) }));
      if (!reply.ok) throw new Error(JSON.stringify(reply));
      return JSON.stringify(reply.data, unpinned);
    }
    const open = indexedDB.open('axiomforge');
    const db = await new Promise((resolve, reject) => { open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
    const read = db.transaction('entities').objectStore('entities').get(${JSON.stringify(entity)});
    const row = await new Promise((resolve, reject) => { read.onsuccess = () => resolve(read.result); read.onerror = () => reject(read.error); });
    db.close();
    return JSON.stringify([row], unpinned);
  })()`);
const slotsAre = (page: Page, key: string, want: string[], what: string) =>
  eventually(() => slots(page, key), (now) => now.join() === want.join(), (now) => `${what}: the slots of ${key} are ${now.join()}, not ${want.join()}`);
/** The relation the Inspector shows, by its stored title. */
const inspected = (page: Page) => page.evaluate<string>(`document.querySelector('.inspector-editor .title-input')?.value ?? ''`);
const shows = (page: Page, title: string, what: string) => eventually(() => inspected(page), (now) => now === title, (now) => `${what}: the Inspector names "${now}", not ${title}`);
const toast = (page: Page, text: string, what: string, selector = '.toast:not(.toast-error) span') =>
  page.waitFor(`[...document.querySelectorAll(${JSON.stringify(selector)})].some((e) => e.textContent.includes(${JSON.stringify(text)}))`, what);
/** The lines of the board labelled with this role. */
const labelled = (page: Page, role: string) => page.evaluate<number>(`[...document.querySelectorAll('.edge-label')].filter((e) => e.textContent.trim() === ${JSON.stringify(role)}).length`);
const middle = async (page: Page, selector: string) => centre(await rectOf(page, selector));

/** Drags the handle of card `from` to a point, sees the hub marked there, and lets go, after `beforeUp`. */
async function join(page: Page, from: string, to: Point, hub: string, beforeUp?: () => Promise<void>): Promise<void> {
  await pull(page, name(from), to);
  await eventually(() => marked(page), (now) => now === id(hub), (now) => `at ${JSON.stringify(to)} the marked card is ${now}, not the hub ${hub}`);
  const under = await page.evaluate<string | null>(`document.elementFromPoint(${to.x}, ${to.y})?.closest('[data-board-id]')?.dataset.boardId ?? null`);
  expect(under === id(hub), `the release for ${hub} would land on ${under}`);
  await beforeUp?.();
  await up(page, to);
}
const onHub = (page: Page) => middle(page, node(HUB));

/** A placed hub: the note joins as "member", one step; there already; a group. */
async function placed({ page }: Target): Promise<void> {
  const [note, spot, hub, members] = [await stored(page, id('n1')), await placeOf(page, name('n1')), await placeOf(page, HUB), await labelled(page, 'member')];
  await join(page, 'n1', await onHub(page), 'hub');
  await slotsAre(page, 'hub', [...BASE, 'n1:member'], 'a drop on a hub');
  await shows(page, HUB, 'a drop on a hub');
  await eventually(() => labelled(page, 'member'), (now) => now === members + 1, (now) => `${now} lines say "member", not ${members + 1}`);
  expect((await stored(page, id('n1'))) === note, 'joining changed the note');
  expect((await placeOf(page, name('n1'))) === spot && (await placeOf(page, HUB)) === hub, 'joining moved the card or the placed hub');
  await undo(page);
  await slotsAre(page, 'hub', BASE, 'its undo');
  await redo(page);
  await slotsAre(page, 'hub', [...BASE, 'n1:member'], 'its redo');

  // There already, under another role: said so, selected, nothing written.
  await select(page, name('n4'));
  const row = await stored(page, id('hub'));
  await join(page, 'm1', await onHub(page), 'hub');
  await toast(page, `“${name('m1')}” is already in “${HUB}”.`, 'no message for a member that was there');
  await shows(page, HUB, 'a member that was there');
  await settled(page);
  expect((await slots(page, 'hub')).join() === [...BASE, 'n1:member'].join() && (await stored(page, id('hub'))) === row, 'a member that was there was written');

  // A group: kept when the drag is called off, ended when the note joins.
  await select(page, name('n3'));
  await click(page, name('n4'), CTRL);
  await grouped(page, [name('n3'), name('n4')], 'a group');
  const to = await onHub(page);
  await pull(page, name('n3'), to);
  await eventually(() => marked(page), (now) => now === id('hub'), (now) => `the hub is not marked: ${now}`);
  await page.press('Escape');
  await up(page, to);
  await settled(page);
  await grouped(page, [name('n3'), name('n4')], 'a drag to a hub called off');
  expect((await slots(page, 'hub')).length === 3, 'a drag called off joined');
  await join(page, 'n3', to, 'hub');
  await shows(page, HUB, 'a drop with a group');
  expect((await page.count('.board-node[aria-pressed="true"]')) === 0, 'the group stayed after joining');
  await slotsAre(page, 'hub', [...BASE, 'n1:member', 'n3:member'], 'a drop with a group');
  await undo(page);
  await slotsAre(page, 'hub', [...BASE, 'n1:member'], 'its undo');
  await undo(page);
  await slotsAre(page, 'hub', BASE, 'the first undone again');
}

/** The first write held, or refused; a relation that has gone since the board was drawn. */
async function held({ page, platform }: Target, rows: Rows): Promise<void> {
  const to = await onHub(page);
  let letGo = await holdWrites(page, platform);
  await join(page, 'n3', to, 'hub');
  await join(page, 'n3', to, 'hub');
  await letGo();
  await toast(page, 'is already in', 'the second of two quick drops said nothing');
  await settled(page);
  await slotsAre(page, 'hub', [...BASE, 'n3:member'], 'two quick drops');
  // One step: the first undo takes the member out.
  await undo(page);
  await slotsAre(page, 'hub', BASE, 'the undo of two quick drops');

  letGo = await holdWrites(page, platform);
  await join(page, 'n4', to, 'hub');
  await undo(page);
  await letGo();
  await toast(page, `Undone: Added “${name('n4')}”`, 'an undo while the write was held');
  await slotsAre(page, 'hub', BASE, 'an undo while the write was held');

  letGo = await holdWrites(page, platform);
  await join(page, 'n4', to, 'hub');
  await letGo(true);
  await toast(page, WRITE_FAILED, 'no message for a failed write', '.toast-error span');
  await settled(page);
  expect((await slots(page, 'hub')).join() === BASE.join(), 'a failed write left a member');
  await page.click('.toast-error button', 'Dismiss'); // the long message can cover a hub on a small window

  // A group made while the write is held stays.
  const status = () => page.evaluate<string>(`document.querySelector('.inspector-pane [role="status"]').textContent`);
  letGo = await holdWrites(page, platform);
  await join(page, 'n4', to, 'hub');
  await click(page, name('n1'), CTRL);
  await click(page, name('n2'), CTRL);
  await eventually(status, (now) => now !== '', () => 'no group was made while the write was held');
  await letGo();
  await slotsAre(page, 'hub', [...BASE, 'n4:member'], 'a drop with a group made after it');
  await settled(page);
  await sleep(300);
  expect((await status()) !== '', 'the join’s arrival ended a group made since');
  await page.press('Escape');
  // The board's line to n4, by its slot's id.
  const spoke = `[data-board-id="${(await storedSlots(page)).find((r) => r.relationId === id('hub') && r.targetId === id('n4'))!.id}"]`;
  await page.waitFor(`!!document.querySelector('${spoke}')`, 'the line of the member that joined');
  await undo(page);
  await slotsAre(page, 'hub', BASE, 'its undo');
  // The board has read the undo: no read of it is left to see the row written below.
  await page.waitFor(`!document.querySelector('${spoke}')`, 'the line of the undone member gone');

  // Trashed behind the board's back once the hub is marked, so the drop is on a hub still drawn.
  const gone = rows.entities.find((e) => e.id === id('rest'))!;
  const rest = await slots(page, 'rest');
  const trashed = { ...gone, deletedAt: Date.now() };
  await join(page, 'n4', await middle(page, node(HIDDEN)), 'rest', () => writeRows(page, { entities: [trashed], roles: [] }));
  await toast(page, 'That relation or note is no longer active, so nothing was added.', 'no sentence for a relation that has gone', '.toast-error span');
  expect((await slots(page, 'rest')).join() === rest.join(), 'a relation that has gone got a member');
  await writeRows(page, { entities: [gone], roles: [] });
  // Neither write told the app: read again, whatever the board saw between them.
  await reload(page);
  await showWhiteboard(page);
  await page.waitFor(`!!document.querySelector('${node(HIDDEN)}')`, 'the hub put back');
}

/** An automatic hub stays automatic and moves; what lies on a hub counts as the hub. */
async function others({ page }: Target): Promise<void> {
  const was = await placeOf(page, AUTO);
  await join(page, 'n2', await middle(page, node(AUTO)), 'auto');
  await slotsAre(page, 'auto', ['m1:member', 'm2:member', 'm3:member', 'n2:member'], 'a drop on an automatic hub');
  await shows(page, AUTO, 'a drop on an automatic hub');
  await eventually(() => placeOf(page, AUTO), (now) => now !== was, () => 'the automatic hub did not move to the middle of its members');
  const off = async () => {
    const hub = await middle(page, node(AUTO));
    const members = await Promise.all(['m1', 'm2', 'm3', 'n2'].map((key) => middle(page, node(name(key)))));
    const mean = (axis: 'x' | 'y') => members.reduce((sum, m) => sum + m[axis], 0) / members.length;
    return Math.hypot(hub.x - mean('x'), hub.y - mean('y')) / ZOOM;
  };
  await eventually(off, (units) => units < 1.5, (units) => `the automatic hub is ${units} units from the middle of its members`);
  expect((await page.count(`${node(AUTO)}.auto`)) === 1, 'the automatic hub was pinned');
  await undo(page);
  await eventually(() => placeOf(page, AUTO), (now) => now === was, (now) => `after undo the automatic hub is at ${now}, not ${was}`);

  const rest = ['m3:member', 'x1:member', 'x2:member'];
  for (const [from, part] of [['n1', '.hidden-badge'], ['n2', '.node-remove']] as const) {
    // The × shows with the pointer on the hub; its corner sticks out of it.
    const box = await rectOf(page, `${node(HIDDEN)} ${part}`);
    const spot = part === '.node-remove' ? { x: box.x + box.w - 3, y: box.y + 3 } : centre(box);
    await pull(page, name(from), spot);
    const on = await page.evaluate<boolean>(`!!document.elementFromPoint(${spot.x}, ${spot.y})?.closest(${JSON.stringify(part)})`);
    expect(on, `the drop would not be on ${part}`);
    await eventually(() => marked(page), (now) => now === id('rest'), (now) => `on ${part} the marked card is ${now}`);
    await up(page, spot);
    await slotsAre(page, 'rest', [...rest, `${from}:member`], `a drop on ${part}`);
    await shows(page, HIDDEN, `a drop on ${part}`);
    expect((await page.count(node(HIDDEN))) === 1 && (await page.count(`${node(HIDDEN)} .hidden-badge`)) === 1, `a drop on ${part} pressed it`);
    await undo(page);
    await slotsAre(page, 'rest', rest, 'its undo');
  }

  await join(page, 'n2', await onHub(page), 'hub');
  await slotsAre(page, 'hub', [...BASE, 'n2:member'], 'a drop before a reload');
  await reload(page);
  await showWhiteboard(page);
  await page.waitFor(`!!document.querySelector('${node(HUB)}')`, 'the hub after a reload');
  await slotsAre(page, 'hub', [...BASE, 'n2:member'], 'after a reload');
  await eventually(() => labelled(page, 'effect'), (now) => now === 1, (now) => `after a reload ${now} lines say "effect"`);
}

async function painted({ page }: Target): Promise<void> {
  const between = { x: TWO.at.x + 260, y: TWO.at.y + 30 };
  await bring(page, between);
  /** Takes the handle of the card `TWO` to a place of the board, which is painted when it gets there. */
  const takeTo = async (place: Point) => {
    await zoomTo(page, 0.4, between);
    const source = await middleOf(page, TWO.at);
    await page.mouse('mouseMoved', source, { button: 'none' });
    await page.waitFor(`!!document.querySelector('.board-node[aria-label="${TWO.name}"] .node-link')`, 'the source has no handle');
    await handleAt(page, TWO.name);
    await pull(page, TWO.name, { x: source.x + 20, y: source.y + 60 });
    await zoomTo(page, 0.34, between);
    await page.waitFor(PAINTED, 'the board is not painted below 35%');
    // middleOf is of a card: it gives the place 100 right of and 38 below the one asked for.
    const goal = await middleOf(page, { x: place.x - 100, y: place.y - 38 });
    await move(page, goal);
    return goal;
  };
  const goal = await takeTo({ x: TWO.at.x + 500, y: TWO.at.y + 22 }); // the middle of the hub
  await eventually(() => marked(page), (now) => now === id('far'), (now) => `on the painted board the marked card is ${now}, not the hub`);
  expect((await page.count(node(FAR))) === 0 || (await page.evaluate<boolean>(PAINTED)), 'the board is not painted');
  await up(page, goal);
  await slotsAre(page, 'far', ['m1:member', 'm2:member', `${TWO.id}:member`], 'a drop on a painted hub');
  await shows(page, FAR, 'a drop on a painted hub');
  await undo(page);
  await slotsAre(page, 'far', ['m1:member', 'm2:member'], 'its undo');

  // Just inside the hub's box, outside its round end: the card seen there takes the drop.
  const corner = await takeTo({ x: TWO.at.x + 423, y: TWO.at.y + 3 });
  await eventually(() => marked(page), (now) => now === id('corner'), (now) => `in the hub's empty corner the marked card is ${now}`);
  await up(page, corner);
  const linked = `${TWO.name} → ${name('corner')}`;
  await eventually(() => linkName(page), (now) => now === linked, (now) => `the Inspector names "${now}", not ${linked}`);
  expect((await slots(page, 'far')).join() === 'm1:member,m2:member', 'a drop beside the hub joined it');
  await undo(page);
}

export const boardLinkHubFlows: Flow[] = [
  {
    id: 'F104',
    name: 'whiteboard: a card’s link handle, let go on a relation’s hub, adds the note to that relation',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page, platform } = target;
      const viewId = await page.evaluate<string>(VIEW_ID[platform]);
      const rows = seedRows(viewId);
      await showEditor(page);
      await writeRows(page, rows);
      try {
        await reload(page);
        await showWhiteboard(page);
        // The kept view is read before the cards: set sooner, the view would be overwritten.
        await page.waitFor(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Fit' && !b.disabled)`, 'the board’s cards');
        await page.click('.zoom-level');
        await bring(page, MIDDLE);
        await zoomTo(page, ZOOM, MIDDLE);
        for (const part of [placed, held, others]) await timed(part.name, () => part(target, rows));
        await timed('painted', () => onLargeBoard(target, () => painted(target)));
      } finally {
        await reload(page); // lets go of writes a failed check left held
        await showEditor(page);
        const roles = await storedSlots(page);
        const made = roles.map((r) => ({ id: r.relationId })); // the link drawn on the painted board too
        await writeRows(page, { ...rows, entities: [...rows.entities, ...made], roles }, true);
        await reload(page);
      }
    },
  },
];

async function timed(what: string, part: () => Promise<void>): Promise<void> {
  const from = Date.now();
  await part().catch((failure: unknown) => {
    throw new Error(`${what}: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
  });
  console.log(`      F104 ${what}: ${Date.now() - from} ms`);
}

type Rows = ReturnType<typeof seedRows>;

function seedRows(viewId: string) {
  const stamp = Date.now();
  const entity = (key: string, title: string, more: object = {}) => ({
    id: id(key), kind: 'note', title, parentId: null, content: '', props: {}, linkOrigin: null,
    createdAt: stamp, updatedAt: stamp, deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], ...more,
  });
  const entities = [
    ...[...Object.keys(CARDS), ...OFF_BOARD].map((key) => entity(key, name(key))),
    ...RELATIONS.map(({ key }) => entity(key, name(key), { kind: 'relation', linkOrigin: 'explicit' })),
  ];
  const summaries = entities.map((e) => ({ id: e.id, kind: e.kind, title: e.title, firstLine: '', updatedAt: e.updatedAt, deleted: false, inline: false }));
  const roles = RELATIONS.flatMap(({ key, members }) => members.map(([member, roleName], sortOrder) => ({ id: `${id(key)}-${sortOrder}`, relationId: id(key), targetId: id(member), targetBlockId: null, roleName, sortOrder })));
  const placements = [...Object.entries(CARDS), ...RELATIONS.flatMap(({ key, pos }) => (pos ? [[key, pos] as const] : []))].map(([key, pos]) => ({ viewId, entityId: id(key), ...pos, width: null, height: null, styleJson: '{}' }));
  return { entities, summaries, roles, placements };
}
