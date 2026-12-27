// Typing right after "+ Note" or "+ Relation" before the store write lands (F101; docs/architecture/editor.md#typing-right-after-create).

import { CTRL, SHIFT, sleep, type Page } from '../cdp';
import type { Target } from '../targets';
import {
  BOTH,
  EDITOR,
  LIST_COUNT,
  SAVE_MS,
  eventually,
  expect,
  focusBodyEnd,
  holdWrites,
  listHas,
  listLacks,
  newNote,
  openTrash,
  reload,
  rowCenter,
  selectNote,
  showEditor,
  showWhiteboard,
  type Flow,
} from './helpers';

const FIELD = '.pending-body';
const inField = (page: Page) => page.evaluate<boolean>(`!!document.activeElement?.matches('${FIELD}')`);
const inEditor = (page: Page) => page.evaluate<boolean>(`!!document.activeElement?.closest(${JSON.stringify(EDITOR)})`);
const noPending = (page: Page, what: string) =>
  eventually(() => page.count('.pending-pane'), (n) => n === 0, (n) => `${what}: ${n} pending panes left`);
const paragraphs = (page: Page) =>
  page.evaluate<string[]>(`[...document.querySelectorAll('${EDITOR} p')].map((p) => p.textContent ?? '')`);
const errorText = (page: Page) => page.evaluate<string>(`document.querySelector('.toast-error span')?.textContent ?? ''`);

const rectOf = (page: Page, selector: string) =>
  page.evaluate<{ x: number; y: number }>(`(({ left, top }) => ({ x: left, y: top }))(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);

async function whileHeld(
  { page, platform }: Target,
  check: (letGo: (refuse?: boolean) => Promise<void>) => Promise<void>,
): Promise<void> {
  await sleep(SAVE_MS);
  const letGo = await holdWrites(page, platform);
  await check(letGo).catch(async (failure: unknown) => {
    await page.evaluate('window.e2eLetGo?.(false)');
    throw failure;
  });
}

async function waitHandover(page: Page, what: string): Promise<void> {
  await noPending(page, what);
  await eventually(() => inEditor(page), Boolean, () => `${what}: focus did not land in the editor body`);
}

async function noteHeld(target: Target): Promise<void> {
  const { page } = target;
  let fieldPos!: { x: number; y: number };
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    const active = await page.evaluate<string>(`JSON.stringify({ tag: document.activeElement?.tagName, cls: document.activeElement?.className, pending: document.querySelectorAll('${FIELD}').length })`);
    expect(await inField(page), `+ Note: pending body field did not take focus at once (${active})`);
    fieldPos = await rectOf(page, FIELD);
    // Multi-line text with markdown/link syntax, cursor inside line 2, plus Ctrl+F, Delete, and Ctrl+Z in the field.
    await page.type('F101 held');
    await page.press('Enter');
    await page.type('- # [[secondx');
    await page.press('ArrowLeft');
    await page.press('Delete'); // removes 'x' inside the field, never deletes a note
    await page.press('f', CTRL); // must not open the old note's FindBar or steal focus
    expect((await page.count('.find-bar')) === 0 && (await inField(page)), 'Ctrl+F in pending field opened FindBar or stole focus');
    await page.type('z');
    await page.press('z', CTRL); // native field undo, not graph undo
    await eventually(
      () => page.evaluate<string>(`document.querySelector('${FIELD}')?.value ?? ''`),
      (v) => v !== 'F101 held\n- # [[secondz' && v.startsWith('F101 held'),
      (v) => `Ctrl+Z in pending field left "${v}"`,
    );
    await page.press('a', CTRL);
    await page.type('F101 held');
    await page.press('Enter');
    await page.type('- # [[second');
    await page.press('ArrowLeft');
    await page.press('ArrowLeft'); // cursor before "nd"
    await letGo();
  });
  await waitHandover(page, '+ Note held');
  const editorPos = await rectOf(page, EDITOR);
  expect(
    Math.abs(fieldPos.x - editorPos.x) <= 2 && Math.abs(fieldPos.y - editorPos.y) <= 2,
    `pending body jumped on handover: ${JSON.stringify({ fieldPos, editorPos })}`,
  );
  await page.type('!');
  await eventually(
    () => paragraphs(page),
    (p) => JSON.stringify(p) === JSON.stringify(['F101 held', '- # [[seco!nd']),
    (p) => `+ Note held paragraphs: ${JSON.stringify(p)}`,
  );
  const special = await page.evaluate<number>(`document.querySelectorAll('${EDITOR} ul, ${EDITOR} h1, ${EDITOR} .relation-chip').length`);
  expect(special === 0, 'plain text tokens triggered markdown/link formatting during handover');

  // Ctrl+Z after handover undoes typing in the editor and never brings the pending field back.
  await page.press('z', CTRL);
  await eventually(() => paragraphs(page), (p) => p.join('\n') !== 'F101 held\n- # [[seco!nd', (p) => `Ctrl+Z after handover left ${JSON.stringify(p)}`);
  expect((await page.count('.pending-pane')) === 0 && (await inEditor(page)), 'Ctrl+Z after handover brought back pending pane or lost focus');
  await page.press('a', CTRL);
  await page.type('F101 held');
  await page.press('Enter');
  await page.type('- # [[second');
  await page.waitFor(listHas('F101 held'), 'F101 held saved and listed');
}

async function relationHeld(target: Target): Promise<void> {
  const { page } = target;
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Relation');
    expect((await inField(page)) && (await page.count('.pending-pane .kind-relation')) === 1, '+ Relation: pending field missing or unfocused');
    await page.type('F101 rel one');
    await page.press('Enter');
    await page.type('rel two');
    await letGo();
  });
  await waitHandover(page, '+ Relation held');
  await page.type(' ok');
  await eventually(
    () => paragraphs(page),
    (p) => JSON.stringify(p) === JSON.stringify(['F101 rel one', 'rel two ok']),
    (p) => `+ Relation held paragraphs: ${JSON.stringify(p)}`,
  );
  await page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes('+ Add node')`, 'new relation open in Inspector');
  await page.waitFor(listHas('F101 rel one'), 'F101 rel one listed');
}

async function composed(target: Target): Promise<void> {
  const { page } = target;
  const before = await page.evaluate<number>(LIST_COUNT);
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    expect(await inField(page), 'IME: pending field unfocused');
    await page.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
    await letGo();
  });
  // Write has landed and new entity mounted, yet handover waits while composing.
  await page.waitFor(`${LIST_COUNT} > ${before} && !!document.querySelector('.editor-pane .ProseMirror')`, 'new editor mounted behind composing field');
  expect((await page.count('.pending-pane')) === 1 && (await inField(page)), 'handover interrupted active IME composition');
  await page.commit('日本');
  await waitHandover(page, 'IME commit');
  await eventually(() => paragraphs(page), (p) => JSON.stringify(p) === JSON.stringify(['日本']), (p) => `composed body: ${JSON.stringify(p)}`);
  await page.waitFor(listHas('日本'), 'composed note saved and listed');
}

async function clickElsewhere(target: Target): Promise<void> {
  const { page } = target;
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    expect(await inField(page), 'clickElsewhere: pending field unfocused');
    await page.type('F101 away');
    await page.press('Enter');
    await page.type('kept line two');
    await page.clickAt(await rowCenter(page, 'F101 base'));
    await noPending(page, 'clicking another note closes pending field at once');
    await letGo();
  });
  await page.waitFor(listHas('F101 away'), 'typed text saved to new note after clicking elsewhere');
  await sleep(300);
  expect(
    (await page.evaluate<string>(`document.querySelector('.editor-pane .title-input')?.value ?? ''`)) === 'F101 base',
    'focus/selection jumped back from F101 base',
  );
  await page.clickAt(await rowCenter(page, 'F101 away'));
  await eventually(
    () => paragraphs(page),
    (p) => JSON.stringify(p) === JSON.stringify(['F101 away', 'kept line two']),
    (p) => `away note body: ${JSON.stringify(p)}`,
  );

  // Undo right after leaving while write is held waits for the typed body too.
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    expect(await inField(page), 'undo held: pending field unfocused');
    await page.type('F101 undone');
    await page.click('.brand');
    await noPending(page, 'blur before undo');
    await page.press('z', CTRL);
    await letGo();
  });
  await page.waitFor(listLacks('F101 undone'), 'Ctrl+Z undid the new note');
  await page.press('z', CTRL | SHIFT);
  await page.waitFor(listHas('F101 undone'), 'Redo restored the new note with its typed text');
}

async function failedCreate(target: Target): Promise<void> {
  const { page } = target;
  await selectNote(page, 'F101 base');
  const before = await page.evaluate<number>(LIST_COUNT);
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    expect(await inField(page), 'failedCreate: pending field unfocused');
    await page.type('F101 lost text');
    await letGo(true);
  });
  await noPending(page, 'failed create');
  await eventually(
    () => errorText(page),
    (msg) => msg === '“F101 lost text” wasn’t saved: the note couldn’t be created.',
    (msg) => `failed create message: "${msg}"`,
  );
  expect((await page.evaluate<string>(`document.querySelector('.editor-pane .title-input')?.value ?? ''`)) === 'F101 base', 'previous note not restored after failed create');
  await page.click('.toast-error button', 'Dismiss');
  expect((await page.evaluate<number>(LIST_COUNT)) === before && (await page.evaluate<boolean>(listLacks('F101 lost text'))), 'failed create left a note behind');

  // Old note's last typing still saving at the click, and that save failing: stays on old note and names typed text.
  await focusBodyEnd(page);
  await whileHeld(target, async (letGo) => {
    await page.type(' extra');
    await page.click('button', '+ Note');
    expect(await inField(page), 'failed pendingSaved: pending field unfocused');
    await page.type('F101 blocked');
    await letGo(true);
  });
  await noPending(page, 'failed pendingSaved');
  await eventually(
    () => errorText(page),
    (msg) => msg === '“F101 blocked” wasn’t saved: the note couldn’t be created.',
    (msg) => `failed pendingSaved message: "${msg}"`,
  );
  await page.click('.toast-error button', 'Dismiss');
  await eventually(
    () => paragraphs(page),
    (p) => p[0] === 'before extra',
    (p) => `old note lost its typing after failed save: ${JSON.stringify(p)}`,
  );
  // Retry/flush the old note's edit now that writes succeed again.
  await page.click('.editor-pane .title-input');
  await sleep(SAVE_MS);
}

async function twoQuickly(target: Target): Promise<void> {
  const { page } = target;
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    expect(await inField(page), 'twoQuickly 1: pending field unfocused');
    await page.type('F101 quick one');
    await page.click('button', '+ Note');
    expect(await inField(page), 'twoQuickly 2: pending field unfocused');
    await page.type('F101 quick two');
    await letGo();
  });
  await waitHandover(page, 'twoQuickly');
  await page.type(' end');
  await eventually(() => paragraphs(page), (p) => JSON.stringify(p) === JSON.stringify(['F101 quick two end']), (p) => `second quick note: ${JSON.stringify(p)}`);
  await page.waitFor(listHas('F101 quick one'), 'first quick note saved');
  await page.waitFor(listHas('F101 quick two end'), 'second quick note saved');
}

async function contexts(target: Target): Promise<void> {
  const { page } = target;
  // Normal speed (nothing held) with search active: search clears and typing lands.
  await page.click('input.search');
  await page.type('no such note');
  await page.click('button', '+ Note');
  await page.type('F101 normal');
  await waitHandover(page, 'normal + Note');
  await eventually(() => paragraphs(page), (p) => p[0] === 'F101 normal', (p) => `normal + Note: ${JSON.stringify(p)}`);
  await eventually(() => page.evaluate<string>(`document.querySelector('input.search').value`), (v) => v === '', (v) => `search stayed "${v}"`);
  await page.waitFor(listHas('F101 normal'), 'normal + Note listed');

  // From the whiteboard while held.
  await showWhiteboard(page);
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    expect(await inField(page), 'from whiteboard: pending field unfocused');
    await page.type('F101 from board');
    await letGo();
  });
  await waitHandover(page, 'from whiteboard');
  await eventually(() => paragraphs(page), (p) => p[0] === 'F101 from board', (p) => `from whiteboard: ${JSON.stringify(p)}`);
  await page.waitFor(listHas('F101 from board'), 'from board listed');

  // From the Trash while held.
  await openTrash(page);
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    expect(await inField(page), 'from Trash: pending field unfocused');
    await page.type('F101 from trash');
    await letGo();
  });
  await waitHandover(page, 'from Trash');
  await page.waitFor(`!document.querySelector('.trash-list')`, 'Trash closed after + Note');
  await eventually(() => paragraphs(page), (p) => p[0] === 'F101 from trash', (p) => `from Trash: ${JSON.stringify(p)}`);
  await page.waitFor(listHas('F101 from trash'), 'from trash listed');

  // Narrow layout (<= 900 px stacked panes): field aligns and hands over cleanly.
  await page.send('Emulation.setDeviceMetricsOverride', { width: 750, height: 700, deviceScaleFactor: 1, mobile: false });
  try {
    await sleep(150);
    let narrowField!: { x: number; y: number };
    await whileHeld(target, async (letGo) => {
      await page.click('button', '+ Note');
      expect(await inField(page), 'narrow layout: pending field unfocused');
      narrowField = await rectOf(page, FIELD);
      await page.type('F101 narrow');
      await letGo();
    });
    await waitHandover(page, 'narrow layout');
    const narrowEditor = await rectOf(page, EDITOR);
    expect(
      Math.abs(narrowField.x - narrowEditor.x) <= 2 && Math.abs(narrowField.y - narrowEditor.y) <= 2,
      `narrow layout jumped on handover: ${JSON.stringify({ narrowField, narrowEditor })}`,
    );
    await eventually(() => paragraphs(page), (p) => p[0] === 'F101 narrow', (p) => `narrow layout: ${JSON.stringify(p)}`);
    await page.waitFor(listHas('F101 narrow'), 'narrow note listed');
  } finally {
    await page.send('Emulation.clearDeviceMetricsOverride');
    const viewport = /^(\d+)x(\d+)$/.exec(process.env.E2E_VIEWPORT ?? '');
    if (viewport) await page.send('Emulation.setDeviceMetricsOverride', { width: Number(viewport[1]), height: Number(viewport[2]), deviceScaleFactor: 1, mobile: false });
  }

  await showEditor(page);
  await sleep(SAVE_MS);
  await reload(page);
  await page.waitFor(listHas('F101 narrow'), 'persisted across reload');
}

export const createTypingFlows: Flow[] = [
  {
    id: 'F101',
    name: '+ Note and + Relation keep everything typed before the write lands: multi-line body, cursor, IME composition, clicking elsewhere, failed create, two quickly, and normal speed',
    platforms: BOTH,
    async run(target) {
      const { page } = target;
      await showEditor(page);
      await newNote(page, 'F101 base', 'before');
      for (const part of [noteHeld, relationHeld, composed, clickElsewhere, failedCreate, twoQuickly, contexts]) {
        const started = Date.now();
        await part(target).catch((failure: unknown) => {
          throw new Error(`${part.name}: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
        });
        console.log(`      F101 ${part.name}: ${Date.now() - started} ms`);
      }
    },
  },
];
