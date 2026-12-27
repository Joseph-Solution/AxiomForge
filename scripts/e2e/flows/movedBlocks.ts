// Undo around blocks moved between notes (decision #133) flows (F79–F83). They drive the wiring that the
// headless tests copy (tests/movedNotes.ts): the app's own editors, its Ctrl+Z and the save conflict.

import { ALT, CTRL, SHIFT, sleep, type Page } from '../cdp';
import {
  BOTH,
  EDITOR,
  MENU,
  SAVE_MS,
  clickUndo,
  deleteNote,
  eventually,
  expect,
  focusBodyEnd,
  newNote,
  pickSuggestion,
  placeCaret,
  reload,
  selectNote,
  waitReady,
  type Flow,
} from './helpers';

const INSPECTOR = '.inspector-pane .ProseMirror';

/** An editor's lines as `text#blockId`, each link in them marked when it is not an active one's. */
const read = (page: Page, editor = EDITOR) =>
  page.evaluate<string>(
    `[...document.querySelectorAll('${editor} p')].filter((p) => p.textContent.trim()).map((p) => p.textContent.trim() + [...p.querySelectorAll('.relation-chip')].map((c) => '[' + c.dataset.relationId + (c.classList.contains('broken') ? ' BROKEN' : '') + ']').join('') + '#' + p.dataset.blockId).join('|')`,
  );
const reads = (page: Page, want: string, what: string, editor = EDITOR) =>
  eventually(() => read(page, editor), (got) => got === want, (got) => `${what}: ${got}, not ${want}`);
/** Still `want` after a moment: for a key that must change nothing. */
async function still(page: Page, want: string, what: string, editor = EDITOR) {
  await sleep(SAVE_MS);
  const got = await read(page, editor);
  expect(got === want, `${what}: ${got}, not ${want}`);
}
/** The lines of `got`, in any order: where a returned block goes is not what these flows are about. */
const sorted = (got: string) => got.split('|').sort().join('|');

/** `beforeEnter` runs with the target chosen; with it, the move is not waited for. */
export async function moveTo(page: Page, lineStart: string, target: string, beforeEnter?: () => Promise<void>) {
  await page.hover(`${EDITOR} p`, lineStart);
  await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, `the handle of "${lineStart}"`);
  await page.click('[aria-label="Drag to move block"]');
  await page.waitFor(`!!document.activeElement?.closest(${JSON.stringify(MENU)})`, 'the block menu, focused');
  await page.press('ArrowDown');
  await page.waitFor(`document.activeElement?.textContent.includes('Move to…')`, 'Move to… focused');
  await page.press('Enter');
  await page.waitFor(`document.activeElement?.matches('.move-picker-search')`, 'the search box focused');
  await page.type(target);
  await page.waitFor(`document.querySelector('${MENU} [role="option"][aria-selected="true"]')?.textContent.includes(${JSON.stringify(target)})`, 'the target offered first');
  await beforeEnter?.();
  await page.press('Enter');
  if (!beforeEnter) await page.waitFor(`document.querySelector('.toast:not(.toast-error)')?.textContent.startsWith(${JSON.stringify(`Moved to “${target}”`)})`, 'the message');
}

/** A note with these lines, one of them ending in a [[link]] to `linked`. Each is typed as an undo step of its own. */
async function noteWith(page: Page, title: string, lines: string[], linked: string) {
  await newNote(page, title, lines[0]);
  await focusBodyEnd(page);
  for (const line of lines.slice(1)) {
    await page.press('Enter');
    await sleep(600);
    if (line === 'two ') {
      await page.type(`two [[${linked}`);
      await pickSuggestion(page, linked);
    } else await page.type(line);
    await sleep(600);
  }
  await sleep(SAVE_MS);
}

export const movedBlocksFlows: Flow[] = [
  {
    id: 'F79',
    name: 'after a block moves between notes, Ctrl+Z in the note undoes nothing typed before: neither after the move nor after its undo; lines moved across its place, a join and its undo, redo and a reload never double, lose or unlink it',
    platforms: BOTH,
    async run({ page }) {
      const [SRC, DEST, LINKED, OTHER] = ['E2E Over', 'E2E Over dest', 'E2E Over linked', 'E2E Over scrap'];
      await newNote(page, LINKED);
      await newNote(page, OTHER);
      await newNote(page, DEST, 'target');
      await noteWith(page, SRC, ['one', 'two ', 'three', 'four'], LINKED);
      await placeCaret(page, 'one', 'end');
      await page.type('!');
      await sleep(SAVE_MS);
      const all = await read(page);
      const [one, two, three, four] = all.split('|');
      expect(one.startsWith('one!#') && /^two .*\[/.test(two) && !two.includes('BROKEN') && four.startsWith('four#'), `the note: ${all}`);
      const gone = [one, three, four].join('|');

      // Out, and something else done in the list: Ctrl+Z in the note has nothing of its own left.
      await moveTo(page, 'two', DEST);
      await reads(page, gone, 'after the move');
      await deleteNote(page, OTHER);
      await sleep(SAVE_MS);
      await placeCaret(page, 'three', 'end');
      await page.press('z', CTRL);
      await still(page, gone, 'Ctrl+Z after the move and a delete in the list');
      // From the list: the delete, then the move. Nothing typed before is back in the editor's history.
      await selectNote(page, SRC);
      await page.press('z', CTRL);
      await sleep(SAVE_MS);
      await page.press('z', CTRL);
      await reads(page, all, 'after the move is undone');
      await placeCaret(page, 'three', 'end');
      await page.press('z', CTRL);
      await still(page, all, 'Ctrl+Z after the move is undone');

      // The reported sequence: out, a line moved by the keys across its place, Undo, Ctrl+Z, redo.
      await moveTo(page, 'two', DEST);
      await reads(page, gone, 'after the second move');
      await placeCaret(page, 'three', 'end');
      await page.press('ArrowUp', ALT | SHIFT);
      await sleep(600);
      await clickUndo(page);
      const back = await eventually(() => read(page), (got) => sorted(got) === sorted(all), (got) => `after Undo: ${got}, not the lines of ${all}`);
      await placeCaret(page, 'four', 'end');
      for (let i = 1; i <= 3; i++) {
        await page.press('z', CTRL);
        await still(page, back, `Ctrl+Z ${i} after Undo`);
      }
      await page.press('z', CTRL | SHIFT);
      await eventually(() => read(page), (got) => !got.includes(two), (got) => `after Ctrl+Shift+Z, the move again: ${got}`);
      await page.press('z', CTRL);
      await reads(page, back, 'after Ctrl+Z of the redone move');

      // Out, the line after its place joined to the one before with Backspace, that undone, a line moved by
      // the keys, Undo, Ctrl+Z: the returned line and its link stay.
      await moveTo(page, 'two', DEST);
      await placeCaret(page, 'four', 'start');
      await page.press('Backspace');
      await sleep(700);
      await page.press('z', CTRL);
      await sleep(700);
      await placeCaret(page, 'one!', 'end');
      await page.press('ArrowDown', ALT | SHIFT);
      await sleep(700);
      await clickUndo(page);
      const joined = await eventually(() => read(page), (got) => sorted(got) === sorted(all), (got) => `after Undo of the move past a join: ${got}`);
      await placeCaret(page, 'four', 'end');
      await page.press('z', CTRL);
      await still(page, joined, 'Ctrl+Z after that');

      // Typed on after it came back: that, and only that, is undone.
      await page.type('?');
      await sleep(SAVE_MS);
      await page.press('z', CTRL);
      await reads(page, joined, 'Ctrl+Z of what was typed since');
      await page.press('z', CTRL);
      await still(page, joined, 'and once more');

      await reload(page);
      await selectNote(page, SRC);
      await reads(page, joined, 'after a reload');
      await selectNote(page, DEST);
      const dest = await read(page);
      expect(/^target#[^|]+$/.test(dest), `the other note after a reload: ${dest}`);
    },
  },
  {
    id: 'F80',
    name: 'the Inspector’s editor starts over too: after a move it was no part of, and as the note a block moves into; what was typed in the block there comes back with it',
    platforms: BOTH,
    async run({ page }) {
      const [SRC, DEST, LINKED] = ['E2E Aside', 'E2E Aside dest', 'E2E Aside linked'];
      await newNote(page, LINKED);
      await newNote(page, DEST, 'target');
      await noteWith(page, SRC, ['one', 'two ', 'three'], LINKED);
      await page.click(`${EDITOR} .relation-chip`);
      await page.waitFor(`!!document.querySelector('.inspector-pane .title-input')`, 'the link open in the Inspector');
      await page.click('.inspector-pane .title-input');
      await page.type('E2E Aside link');
      await page.click(INSPECTOR);
      await page.type('about');
      await sleep(SAVE_MS);
      const about = await read(page, INSPECTOR);
      const all = await read(page);

      // A move between the note and another: the link's notes, open beside it, have nothing to undo.
      await moveTo(page, 'three', DEST);
      await page.click(INSPECTOR);
      await page.press('z', CTRL);
      await still(page, about, 'Ctrl+Z in the Inspector after a move elsewhere', INSPECTOR);
      await placeCaret(page, 'one', 'end');
      await page.press('z', CTRL);
      await reads(page, all, 'Ctrl+Z in the note undoes the move');

      // Into the link's notes, typed on there, and back: with what was typed. No key brings it there again.
      await moveTo(page, 'three', 'E2E Aside link');
      await eventually(() => read(page, INSPECTOR), (got) => got.includes('three'), (got) => `the line in the Inspector: ${got}`);
      await page.click(INSPECTOR, 'three');
      await page.press('End');
      await page.type(' more');
      await sleep(SAVE_MS);
      await clickUndo(page);
      const back = `${all} more`.replace(/(three)#([^|]*) more/, '$1 more#$2');
      await reads(page, back, 'the line back, as typed on in the Inspector');
      await reads(page, about, 'the Inspector after the undo', INSPECTOR);
      await page.click(INSPECTOR);
      for (let i = 0; i < 2; i++) await page.press('z', CTRL);
      await still(page, about, 'Ctrl+Z in the Inspector after the undo', INSPECTOR);
      await still(page, back, 'the note after it');

      await reload(page);
      await selectNote(page, SRC);
      await reads(page, back, 'after a reload');
    },
  },
  {
    id: 'F81',
    name: 'two tabs: a line dragged here, moved out in the other tab, typing here keeps a conflict copy; Ctrl+Z after that brings the line back into neither',
    platforms: ['browser'],
    async run(target) {
      const { page } = target;
      const [SRC, DEST] = ['E2E Twice', 'E2E Twice dest'];
      await newNote(page, DEST, 'target');
      await newNote(page, SRC, 'two');
      await focusBodyEnd(page);
      for (const line of ['one', 'three']) {
        await page.press('Enter');
        await page.type(line);
        await sleep(600);
      }
      await page.hover(`${EDITOR} p`, 'two');
      await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, 'the handle of "two"');
      const grip = await page.center('[aria-label="Drag to move block"]');
      const to = await page.evaluate<{ x: number; y: number }>(`(() => {
        const last = [...document.querySelectorAll('${EDITOR} p')].find((p) => p.textContent === 'three').getBoundingClientRect();
        return { x: last.left + 20, y: last.bottom - 2 };
      })()`);
      expect((await page.html5Drag(grip, to)) === 'dropped', 'the drag within the note');
      await eventually(() => read(page), (got) => /^one#[^|]+\|three#[^|]+\|two#[^|]+$/.test(got), (got) => `after the drag: ${got}`);
      await sleep(SAVE_MS);
      const second = await target.openSecondTab!();
      try {
        await waitReady(second.page);
        await selectNote(second.page, SRC);
        await moveTo(second.page, 'two', DEST);
        await sleep(SAVE_MS);
      } finally {
        await second.close();
      }
      await placeCaret(page, 'one', 'end');
      await page.type('X');
      await page.waitFor(`document.querySelector('.toast-error')?.textContent.includes('conflict copy')`, 'the conflict notice');
      const stored = await eventually(() => read(page), (got) => /^one#[^|]+\|three#[^|]+$/.test(got), (got) => `this tab shows the stored note: ${got}`);
      await placeCaret(page, 'one', 'end');
      for (let i = 1; i <= 3; i++) {
        await page.press('z', CTRL);
        await still(page, stored, `Ctrl+Z ${i} after the conflict`);
      }
      await reload(page);
      await selectNote(page, SRC);
      await reads(page, stored, 'after a reload');
      await selectNote(page, DEST);
      const dest = await read(page);
      expect(/^target#[^|]+\|two#[^|]+$/.test(dest), `the other note: ${dest}`);
    },
  },
  {
    id: 'F82',
    name: 'two tabs: a line dragged here, moved out in the other tab, then a link removed with × in the Inspector here: the note drops the line, Ctrl+Z puts the link back, and nothing brings the line back',
    platforms: ['browser'],
    async run(target) {
      const { page } = target;
      const [SRC, DEST, LINKED] = ['E2E Left', 'E2E Left dest', 'E2E Left linked'];
      await newNote(page, LINKED);
      await newNote(page, DEST, 'target');
      await noteWith(page, SRC, ['one', 'two ', 'three'], LINKED);
      await page.hover(`${EDITOR} p`, 'one');
      await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, 'the handle of "one"');
      const grip = await page.center('[aria-label="Drag to move block"]');
      const to = await page.evaluate<{ x: number; y: number }>(`(() => {
        const last = [...document.querySelectorAll('${EDITOR} p')].find((p) => p.textContent === 'three').getBoundingClientRect();
        return { x: last.left + 20, y: last.bottom - 2 };
      })()`);
      expect((await page.html5Drag(grip, to)) === 'dropped', 'the drag within the note');
      await eventually(() => read(page), (got) => /^two [^|]+\|three#[^|]+\|one#[^|]+$/.test(got), (got) => `after the drag: ${got}`);
      await sleep(SAVE_MS);
      const [two, three] = (await read(page)).split('|');
      const second = await target.openSecondTab!();
      try {
        await waitReady(second.page);
        await selectNote(second.page, SRC);
        await moveTo(second.page, 'one', DEST);
        await sleep(SAVE_MS);
      } finally {
        await second.close();
      }

      // Nothing typed here since, so no save conflicts: the removal is what reads the note again. Not a swap,
      // which empties every history whatever the note holds (decision #137).
      await page.click(`${EDITOR} .relation-chip`, LINKED);
      await page.click(`.inspector-pane [aria-label="Remove the link to ${LINKED}"]`);
      const unlinked = `two#${two.split('#')[1]}|${three}`;
      await reads(page, unlinked, 'after the removal: the stored note, without the line moved out');
      await sleep(SAVE_MS);
      await placeCaret(page, 'three', 'end');
      await page.press('z', CTRL);
      const back = `${two}|${three}`;
      await reads(page, back, 'Ctrl+Z puts the link back');
      await sleep(SAVE_MS);
      await placeCaret(page, 'three', 'end');
      for (let i = 2; i <= 3; i++) {
        await page.press('z', CTRL);
        await still(page, back, `Ctrl+Z ${i} brings back the drag or the line`);
      }
      await reload(page);
      await selectNote(page, SRC);
      await reads(page, back, 'after a reload');
      await selectNote(page, DEST);
      const dest = await read(page);
      expect(/^target#[^|]+\|one#[^|]+$/.test(dest), `the other note: ${dest}`);
    },
  },
  {
    id: 'F83',
    name: 'two tabs: a link to a line deleted in a link’s notes in the Inspector, the line moved out in the other tab, then a save conflict here: Ctrl+Z in the Inspector does not bring the link back',
    platforms: ['browser'],
    async run(target) {
      const { page } = target;
      const [SRC, DEST, LINKED] = ['E2E Stale', 'E2E Stale dest', 'E2E Stale linked'];
      await newNote(page, LINKED);
      await newNote(page, DEST, 'target');
      await noteWith(page, SRC, ['one', 'two ', 'three'], LINKED);
      await page.click(`${EDITOR} .relation-chip`);
      await page.waitFor(`!!document.querySelector('.inspector-pane .title-input')`, 'the link open in the Inspector');
      await page.click(INSPECTOR);
      await page.type(`cites [[${SRC}#three`);
      await pickSuggestion(page, 'three');
      await sleep(600);
      await page.waitFor(`!!document.querySelector('${INSPECTOR} .relation-chip')`, 'the link to the line');
      // The space after the chip, then the chip.
      await page.press('Backspace');
      await page.press('Backspace');
      await eventually(() => page.count(`${INSPECTOR} .relation-chip`), (n) => n === 0, (n) => `the link is still there: ${n}`);
      await sleep(SAVE_MS);
      const cites = await read(page, INSPECTOR);
      const second = await target.openSecondTab!();
      try {
        await waitReady(second.page);
        await selectNote(second.page, SRC);
        await moveTo(second.page, 'three', DEST);
        await sleep(SAVE_MS);
      } finally {
        await second.close();
      }
      await placeCaret(page, 'one', 'end');
      await page.type('X');
      await page.waitFor(`document.querySelector('.toast-error')?.textContent.includes('conflict copy')`, 'the conflict notice');
      await eventually(() => read(page), (got) => /^one#[^|]+\|two [^|]+$/.test(got), (got) => `this tab shows the stored note: ${got}`);
      await page.click(INSPECTOR);
      for (let i = 1; i <= 3; i++) {
        await page.press('z', CTRL);
        await still(page, cites, `Ctrl+Z ${i} in the Inspector after the conflict`, INSPECTOR);
        expect((await page.count(`${INSPECTOR} .relation-chip`)) === 0, `Ctrl+Z ${i} brought the link back`);
      }
      await reload(page);
      await selectNote(page, SRC);
      await page.click(`${EDITOR} .relation-chip`);
      await reads(page, cites, 'the link’s notes after a reload', INSPECTOR);
      expect((await page.count(`${INSPECTOR} .relation-chip`)) === 0, 'the link is back after a reload');
    },
  },
];
