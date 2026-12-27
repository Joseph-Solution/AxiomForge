// Text typed right after "+ Note" or "+ Relation", before the new editor is there (F101).

import { CTRL, sleep, type Page } from '../cdp';
import type { Target } from '../targets';
import { BOTH, EDITOR, LIST_COUNT, SAVE_MS, eventually, expect, holdWrites, newNote, reload, rowCenter, selectNote, showEditor, type Flow } from './helpers';

const FIELD = 'textarea.typed-ahead';

const inEditor = (page: Page) => page.evaluate<boolean>(`!!document.activeElement?.closest(${JSON.stringify(EDITOR)})`);
const paragraphs = (page: Page) => page.evaluate<string[]>(`[...document.querySelectorAll('${EDITOR} p')].map((p) => p.textContent ?? '')`);
const titleShown = (page: Page) => page.evaluate<string>(`document.querySelector('.editor-pane .title-input')?.value ?? ''`);
const body = (page: Page, lines: string[], what: string) =>
  eventually(() => paragraphs(page), (p) => JSON.stringify(p) === JSON.stringify(lines), (p) => `${what}: the body is ${JSON.stringify(p)}, not ${JSON.stringify(lines)}`);

async function fieldHasFocus(page: Page, label: string, what: string): Promise<void> {
  const focused = await page.evaluate<string>(`document.activeElement?.matches('${FIELD}') ? document.activeElement.getAttribute('aria-label') : ''`);
  expect(focused === label, `${what}: the field named "${label}" doesn't have the focus`);
}

/** The text went in: nothing of the field is left, and the editor has the focus. */
async function taken(page: Page, what: string): Promise<void> {
  await eventually(() => page.count(FIELD), (n) => n === 0, (n) => `${what}: ${n} fields left`);
  await eventually(() => inEditor(page), Boolean, () => `${what}: the focus isn't in the new body`);
}

/** The message names the text, and nothing of the field is left. */
async function named(page: Page, text: string, what: string): Promise<void> {
  const wanted = `“${text}” wasn’t put into the new note.`;
  await eventually(
    () => page.evaluate<string>(`document.querySelector('.toast-error span')?.textContent ?? ''`),
    (message) => message === wanted,
    (message) => `${what}: the message is "${message}", not "${wanted}"`,
  );
  await page.click('.toast-error button', 'Dismiss');
  expect((await page.count(FIELD)) === 0, `${what}: a field was left`);
}

async function whileHeld({ page, platform }: Target, check: (letGo: (refuse?: boolean) => Promise<void>) => Promise<void>): Promise<void> {
  await sleep(SAVE_MS); // what was typed before is saved, so only the new write is held
  const letGo = await holdWrites(page, platform);
  await check(letGo).catch(async (failure: unknown) => {
    await page.evaluate('window.e2eLetGo?.(false)');
    throw failure;
  });
}

async function noteHeld(target: Target): Promise<void> {
  const { page } = target;
  await selectNote(page, 'F101 base');
  const view = () => page.evaluate<string>(`JSON.stringify([document.querySelector('.editor-pane').getBoundingClientRect(), scrollX, scrollY])`);
  const before = await view();
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    await fieldHasFocus(page, 'Note text', '+ Note');
    await page.type('F101 held');
    await page.press('Enter');
    await page.type('second linx');
    await page.press('Backspace');
    await page.type('e');
    expect((await titleShown(page)) === 'F101 base' && (await view()) === before, 'the view changed before the new note was there');
    const unseen = await page.evaluate<boolean>(`(({ width, height }) => width <= 1 && height <= 1 && getComputedStyle(document.querySelector('${FIELD}')).opacity === '0')(document.querySelector('${FIELD}').getBoundingClientRect())`);
    expect(unseen, 'the field can be seen');
    await letGo();
  });
  await taken(page, '+ Note');
  await body(page, ['F101 held', 'second line'], '+ Note');
  await sleep(600); // a later keystroke is an undo step of its own
  await page.type('!'); // at the end: the cursor is there
  await body(page, ['F101 held', 'second line!'], 'typing on');
  await page.press('z', CTRL);
  await body(page, ['F101 held', 'second line'], 'Ctrl+Z after typing on');
  await page.press('z', CTRL);
  await body(page, [''], 'Ctrl+Z of what was typed ahead');
  await page.press('y', CTRL);
  await body(page, ['F101 held', 'second line'], 'redo');
}

async function relationHeld(target: Target): Promise<void> {
  const { page } = target;
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Relation');
    await fieldHasFocus(page, 'Relation notes', '+ Relation');
    await page.type('F101 rel one');
    await page.press('Enter');
    await page.type('rel two');
    await letGo();
  });
  await taken(page, '+ Relation');
  await page.type(' ok');
  await body(page, ['F101 rel one', 'rel two ok'], '+ Relation');
}

async function composed(target: Target): Promise<void> {
  const { page } = target;
  const before = await page.evaluate<number>(LIST_COUNT);
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    await page.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
    await letGo();
  });
  await page.waitFor(`${LIST_COUNT} > ${before} && document.querySelector('.editor-pane .title-input')?.value === '' && !!document.querySelector('${EDITOR}')`, 'the new editor, while composing');
  await sleep(300);
  await fieldHasFocus(page, 'Note text', 'composing when the editor is there');
  await body(page, [''], 'composing when the editor is there');
  await page.commit('日本');
  await taken(page, 'composition ended');
  await page.type('語');
  await body(page, ['日本語'], 'composed');
}

async function secondClick(target: Target): Promise<void> {
  const { page } = target;
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    await page.type('F101 first');
    await page.click('button', '+ Note');
    await fieldHasFocus(page, 'Note text', 'second + Note');
    await page.type('F101 second');
    await letGo();
  });
  await taken(page, 'second + Note');
  await body(page, ['F101 second'], 'second + Note');
  await named(page, 'F101 first', 'second + Note'); // dismissed only now: a click there takes the focus
}

async function openedElsewhere(target: Target): Promise<void> {
  const { page } = target;
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    await page.type('F101 away');
    await page.press('Tab');
    // From the last thing Tab reaches, a further Tab would come to the field, at the end of the page.
    await page.evaluate(`[...document.querySelectorAll('button, input, select, textarea, summary, [tabindex], a[href], [contenteditable="true"]')]
      .filter((e) => !e.matches('${FIELD}') && !e.disabled && e.tabIndex >= 0 && e.getClientRects().length).at(-1).focus()`);
    for (let press = 0; press < 3; press++) {
      await page.press('Tab');
      expect(!(await page.evaluate<boolean>(`document.activeElement.matches('${FIELD}')`)), 'Tab came back into the field');
    }
    await page.clickAt(await rowCenter(page, 'F101 base'));
    await letGo();
  });
  await named(page, 'F101 away', 'another note opened');
  expect((await titleShown(page)) === 'F101 base', 'the note asked for later isn’t shown');
  await body(page, ['before'], 'another note opened');
}

async function failedCreate(target: Target): Promise<void> {
  const { page } = target;
  const before = await page.evaluate<number>(LIST_COUNT);
  await whileHeld(target, async (letGo) => {
    await page.click('button', '+ Note');
    await page.type('F101 lost');
    await letGo(true);
  });
  await named(page, 'F101 lost', 'failed create');
  expect((await titleShown(page)) === 'F101 base' && (await page.evaluate<number>(LIST_COUNT)) === before, 'a failed create changed the view or the list');
}

/** Nothing held back: the letters follow the click, or the Enter on the button, at once. */
async function unheld({ page }: Target): Promise<void> {
  await page.click('button', '+ Note');
  await page.type('F101 at once');
  await taken(page, 'at once');
  await body(page, ['F101 at once'], 'at once');
  await page.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '+ Note').focus()`);
  await page.press('Enter');
  await page.type('F101 by key');
  await taken(page, 'by key');
  await body(page, ['F101 by key'], 'by key');
  await sleep(SAVE_MS);
  await reload(page);
  await page.clickAt(await rowCenter(page, 'F101 by key')); // untitled: named by its first line
  await body(page, ['F101 by key'], 'after a reload');
}

/** The editor's code still on its way, or lost. Browser only: the desktop app reads it from itself. */
async function editorLoading({ page, platform }: Target): Promise<void> {
  // Held back writes and requests are both let go by the reload at the end.
  if (platform !== 'browser') return;
  const seen = page.problems.length;
  const chunk = { patterns: [{ urlPattern: '*EntityPane*' }] };
  const clickAndType = async (text: string) => {
    await reload(page); // nothing is open, so the editor's code isn't loaded
    await page.send('Fetch.enable', chunk);
    const asked = page.once('Fetch.requestPaused');
    await page.click('button', '+ Note');
    await page.type(text);
    return (await asked).requestId as string;
  };
  try {
    let requestId = await clickAndType('F101 slow');
    await sleep(300);
    await fieldHasFocus(page, 'Note text', 'editor still loading');
    await page.send('Fetch.continueRequest', { requestId });
    await page.send('Fetch.disable');
    await taken(page, 'editor loaded late');
    await body(page, ['F101 slow'], 'editor loaded late');

    requestId = await clickAndType('F101 passed by');
    await sleep(300);
    await page.clickAt(await rowCenter(page, 'F101 base'));
    await named(page, 'F101 passed by', 'another note opened while the editor loads');
    await page.send('Fetch.continueRequest', { requestId });
    await page.send('Fetch.disable');
    await body(page, ['before'], 'another note opened while the editor loads');

    requestId = await clickAndType('F101 no editor');
    await page.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
    await named(page, 'F101 no editor', 'the editor can’t be loaded');

    // Another note's editor fails to load while a newer one is still being made: its text goes on waiting.
    requestId = await clickAndType('F101 older');
    await sleep(500); // it is made and chosen, its editor still on the way
    const letGo = await holdWrites(page, platform);
    await page.click('button', '+ Note');
    await page.type('F101 newer');
    await page.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
    await page.waitFor(`document.body.innerText.includes('Could not load this view.')`, 'the older editor failed');
    await fieldHasFocus(page, 'Note text', 'another editor failed');
    await letGo();
  } finally {
    await page.send('Fetch.disable');
    await reload(page);
    page.problems.splice(seen); // the failed request, on purpose
  }
}

export const typedAheadFlows: Flow[] = [
  {
    id: 'F101',
    name: 'Text typed right after + Note or + Relation goes into the new body, or a message names it',
    platforms: BOTH,
    async run(target) {
      const { page } = target;
      await showEditor(page);
      await newNote(page, 'F101 base', 'before');
      for (const part of [noteHeld, relationHeld, composed, secondClick, openedElsewhere, failedCreate, unheld, editorLoading]) {
        await part(target).catch((failure: unknown) => {
          throw new Error(`${part.name}: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
        });
      }
    },
  },
];
