// Graph undo/redo and whiteboard interaction flows (F47–F52).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CTRL, SHIFT, sleep } from '../cdp';
import {
  BOTH,
  EDITOR,
  SAVE_MS,
  WRITE_FAILED,
  card,
  cardExpr,
  chipsAre,
  chooseFolder,
  closeTrash,
  deleteNote,
  dropOnBoard,
  emptyTrash,
  eventually,
  expect,
  expectNotice,
  focusBodyEnd,
  holdOf,
  holdWrites,
  listHas,
  listLacks,
  listNames,
  newNote,
  openTrash,
  pickSuggestion,
  reload,
  selectNote,
  showEditor,
  showWhiteboard,
  toBareBoard,
  trashHas,
  waitReady,
  type Flow,
} from './helpers';
import { moveTo } from './movedBlocks';

export const undoAndBoardFlows: Flow[] = [
  {
    id: 'F47',
    name: 'graph undo: Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y take back and redo a delete, a Trash restore, a new note and an import, outside the editor and text fields; a purge forgets them, a reload empties the history, another tab’s change is refused',
    platforms: BOTH,
    async run(target) {
      const { page, savedDir } = target;
      const toast = (text: string) => `document.querySelector('.toast:not(.toast-error)')?.textContent.includes(${JSON.stringify(text)})`;
      const noError = `!document.querySelector('.toast-error')`;
      const undo = () => page.press('z', CTRL);
      const redo = () => page.press('z', CTRL | SHIFT);
      /** Click a list row: the focus is then on it, outside any text field, where Ctrl+Z is the graph's. */
      const focusList = async (title: string) => {
        await selectNote(page, title);
        const focus = await page.evaluate<string>(`document.activeElement?.tagName + '|' + (document.activeElement?.isContentEditable ?? false)`);
        expect(!/^(INPUT|TEXTAREA)\|/.test(focus) && !focus.endsWith('|true'), `the focus is in a text field: ${focus}`);
      };

      await newNote(page, 'E2E Undo A', 'alpha');
      await newNote(page, 'E2E Undo B', 'beta');
      await sleep(SAVE_MS);

      // A delete from the list: Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y, Ctrl+Z.
      await deleteNote(page, 'E2E Undo A');
      await page.waitFor(listLacks('E2E Undo A'), 'A deleted');
      await undo();
      await page.waitFor(listHas('E2E Undo A'), 'A back after Ctrl+Z');
      await page.waitFor(toast('Undone: Deleted “E2E Undo A”'), 'the toast saying what was undone');
      await page.waitFor(`[...document.querySelectorAll('.toast button')].some((b) => b.textContent === 'Redo')`, 'Redo in the toast');
      await redo();
      await page.waitFor(listLacks('E2E Undo A'), 'A deleted again after Ctrl+Shift+Z');
      await undo();
      await page.waitFor(listHas('E2E Undo A'), 'A back');
      await page.press('y', CTRL);
      await page.waitFor(listLacks('E2E Undo A'), 'A deleted again after Ctrl+Y');
      await page.click('.toast button', 'Undo'); // the toast's button does the same
      await page.waitFor(listHas('E2E Undo A'), 'A back from the toast');

      // In the editor and in the title, Ctrl+Z is theirs: the graph is not touched.
      await deleteNote(page, 'E2E Undo B');
      await page.waitFor(listLacks('E2E Undo B'), 'B deleted');
      await selectNote(page, 'E2E Undo A');
      await focusBodyEnd(page);
      await page.type('X');
      await page.waitFor(`document.querySelector(${JSON.stringify(EDITOR)})?.textContent === 'alphaX'`, 'X typed');
      await undo();
      await page.waitFor(`document.querySelector(${JSON.stringify(EDITOR)})?.textContent === 'alpha'`, 'the editor’s own undo');
      await page.click('.editor-pane .title-input');
      await undo();
      // The block menu is the editor's too.
      await page.hover(`${EDITOR} p`, 'alpha');
      await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, 'the block handle');
      await page.click('[aria-label="Drag to move block"]');
      await page.waitFor(`!!document.activeElement?.closest('.block-menu')`, 'the block menu, focused');
      await undo();
      await page.press('Escape');
      await sleep(SAVE_MS);
      expect(await page.evaluate<boolean>(listLacks('E2E Undo B')), 'Ctrl+Z in the editor, the title or the block menu brought back a deleted note');
      expect(!(await page.evaluate<boolean>(toast('Undone:'))), 'Ctrl+Z in the editor, the title or the block menu undid a graph change');
      expect(await page.evaluate<boolean>(listHas('E2E Undo A')), 'Ctrl+Z in the editor, the title or the block menu deleted the open note');
      expect((await page.evaluate<string>(`document.querySelector('.editor-pane .title-input').value`)) === 'E2E Undo A', 'the title changed');
      await focusList('E2E Undo A');
      await undo();
      await page.waitFor(listHas('E2E Undo B'), 'B back: from the list, Ctrl+Z is the graph’s');

      // A restore from the Trash, undone and redone.
      await deleteNote(page, 'E2E Undo B');
      await page.waitFor(listLacks('E2E Undo B'), 'B deleted');
      await openTrash(page);
      await page.waitFor(trashHas('E2E Undo B'), 'B in the Trash');
      await page.click('[aria-label="Restore E2E Undo B"]');
      await page.waitFor(`!${trashHas('E2E Undo B')}`, 'B restored');
      await undo();
      await page.waitFor(trashHas('E2E Undo B'), 'B in the Trash again after Ctrl+Z');
      await redo();
      await page.waitFor(`!${trashHas('E2E Undo B')}`, 'B restored again after Ctrl+Shift+Z');
      await closeTrash(page);
      await page.waitFor(listHas('E2E Undo B'), 'B listed');

      // A new note: Ctrl+Z puts it in the Trash and closes it; Ctrl+Shift+Z brings it back, title and all.
      await newNote(page, 'E2E Undo C', 'gamma');
      await sleep(SAVE_MS);
      await focusList('E2E Undo C');
      await undo();
      await page.waitFor(listLacks('E2E Undo C'), 'the new note undone');
      await page.waitFor(`!document.querySelector('.editor-pane .title-input')`, 'the undone note closed');
      await redo();
      await page.waitFor(listHas('E2E Undo C'), 'the new note back after Ctrl+Shift+Z');
      await selectNote(page, 'E2E Undo C');
      await page.waitFor(`document.querySelector(${JSON.stringify(EDITOR)})?.textContent === 'gamma'`, 'its body');

      // An import, undone and redone with the keys.
      const vault = join(savedDir, '..', 'E2E Undo vault');
      mkdirSync(vault, { recursive: true });
      writeFileSync(join(vault, 'E2E Undo imported.md'), 'Links to [[E2E Undo other]].\n');
      writeFileSync(join(vault, 'E2E Undo other.md'), 'other\n');
      await chooseFolder(target, vault);
      await page.waitFor(`!!document.querySelector('.import-question')`, 'the import question');
      await page.click('.import-question button', 'Import');
      await page.waitFor(listHas('E2E Undo imported'), 'the import');
      await focusList('E2E Undo imported');
      await undo();
      await page.waitFor(`${listLacks('E2E Undo imported')}.then((gone) => gone && ${listLacks('E2E Undo other')})`, 'the import undone');
      await page.press('y', CTRL);
      await page.waitFor(`${listHas('E2E Undo imported')}.then((back) => back && ${listHas('E2E Undo other')})`, 'the import redone');
      await selectNote(page, 'E2E Undo imported');
      await page.waitFor(chipsAre(['E2E Undo other']), 'its link, back too');

      // A purge forgets the steps that need what it removed: Ctrl+Z then does nothing, and says nothing.
      await deleteNote(page, 'E2E Undo C');
      await page.waitFor(listLacks('E2E Undo C'), 'C deleted');
      await emptyTrash(page, ['E2E Undo C']);
      await focusList('E2E Undo A');
      await undo(); // the next step back is the import redo: it is undone, not C's delete
      await page.waitFor(listLacks('E2E Undo imported'), 'the import undone, C’s delete forgotten');
      await redo();
      await page.waitFor(listHas('E2E Undo imported'), 'the import redone');
      expect(await page.evaluate<boolean>(listLacks('E2E Undo C')), 'a purged note came back');
      expect(await page.evaluate<boolean>(noError), 'an error was shown');

      // Another tab restores what this one deleted: this tab's Ctrl+Z is refused, and says why.
      if (target.openSecondTab) {
        await deleteNote(page, 'E2E Undo B');
        await page.waitFor(listLacks('E2E Undo B'), 'B deleted');
        const second = await target.openSecondTab();
        try {
          await waitReady(second.page);
          await openTrash(second.page);
          await second.page.waitFor(trashHas('E2E Undo B'), 'B in the other tab’s Trash');
          await second.page.click('[aria-label="Restore E2E Undo B"]');
          await second.page.waitFor(`!${trashHas('E2E Undo B')}`, 'B restored in the other tab');
        } finally {
          await second.close();
        }
        await focusList('E2E Undo A');
        await undo();
        await expectNotice(page, 'Can’t undo the delete of “E2E Undo B”: it has changed since');
      }

      // A reload empties the history.
      await deleteNote(page, 'E2E Undo A');
      await page.waitFor(listLacks('E2E Undo A'), 'A deleted');
      await reload(page);
      await focusList('E2E Undo B');
      await undo();
      await sleep(SAVE_MS);
      expect(await page.evaluate<boolean>(listLacks('E2E Undo A')), 'Ctrl+Z after a reload undid a step from before it');
      expect(await page.evaluate<boolean>(noError), 'Ctrl+Z after a reload showed an error');
    },
  },
  {
    id: 'F48',
    name: 'graph undo in the Inspector: adding a member (and the note made for it), removing one and renaming a role, each undone and redone with the keys; Ctrl+Z in a role field is the field’s; another tab’s change is refused',
    platforms: BOTH,
    async run(target) {
      const { page } = target;
      const toast = (text: string) => `document.querySelector('.toast:not(.toast-error)')?.textContent.includes(${JSON.stringify(text)})`;
      const undo = () => page.press('z', CTRL);
      const redo = () => page.press('z', CTRL | SHIFT);
      const members = (n: number) => `document.querySelectorAll('.inspector-pane .member-row').length === ${n}`;
      const roleOf = (name: string) => `document.querySelector(${JSON.stringify(`[aria-label="Role of ${name}"]`)})?.value`;
      /** A click on the Members heading: the focus leaves the fields, and Ctrl+Z is the graph's. */
      const focusInspector = async () => {
        await page.click('.inspector-pane .section-title', 'Members');
        const focus = await page.evaluate<string>(`document.activeElement?.tagName + '|' + (document.activeElement?.isContentEditable ?? false)`);
        expect(!/^(INPUT|TEXTAREA)\|/.test(focus) && !focus.endsWith('|true'), `the focus is in a text field: ${focus}`);
      };
      const addMember = async (name: string, role?: string) => {
        await page.click('[aria-label="Node to add"]');
        await page.type(name);
        await pickSuggestion(page, name);
        if (role) {
          await page.click('[aria-label="Role of the new node"]');
          await page.type(role);
          await page.press('Escape'); // close the role suggestions
        }
        await page.click('.add-member button[type="submit"]');
      };

      await newNote(page, 'E2E Insp one', 'one');
      await page.click('button', '+ Relation');
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === '' && document.querySelector('.inspector-pane')?.innerText.includes('+ Add node')`, 'the new relation');
      await page.click('.editor-pane .title-input');
      await page.type('E2E Insp R');
      await page.waitFor(listHas('E2E Insp R'), 'the relation, titled');

      // An added member: undone (the relation stays, as it was before), and redone.
      await addMember('E2E Insp one', 'cause');
      await page.waitFor(members(1), 'one member');
      await focusInspector();
      await undo();
      await page.waitFor(members(0), 'the member taken back by Ctrl+Z');
      await page.waitFor(toast('Undone: Added “E2E Insp one” to the relation'), 'the toast saying what was undone');
      expect(await page.evaluate<boolean>(listHas('E2E Insp R')), 'undoing the add deleted the relation');
      await redo();
      await page.waitFor(`${members(1)} && ${roleOf('E2E Insp one')} === 'cause'`, 'the member back with its role after Ctrl+Shift+Z');

      // A member made as a new note: undo sends the note to the Trash too; redo brings both back.
      await addMember('E2E Insp fresh');
      await page.waitFor(members(2), 'two members');
      await page.waitFor(listHas('E2E Insp fresh'), 'the new note');
      await focusInspector();
      await undo();
      await page.waitFor(members(1), 'the new member taken back');
      await page.waitFor(listLacks('E2E Insp fresh'), 'its note in the Trash');
      await redo();
      await page.waitFor(`${members(2)} && ${roleOf('E2E Insp fresh')} === 'member'`, 'the new member back');
      await page.waitFor(listHas('E2E Insp fresh'), 'its note back');

      // A role rename: Ctrl+Z in the role field is the field's; outside it, the graph's.
      await page.click('[aria-label="Role of E2E Insp one"]');
      await page.press('a', CTRL);
      await page.type('reason');
      await page.press('Enter');
      await page.waitFor(`${roleOf('E2E Insp one')} === 'reason'`, 'the renamed role');
      await sleep(SAVE_MS);
      await page.click('[aria-label="Role of E2E Insp fresh"]');
      await page.press('End');
      await page.type('zz');
      await undo();
      await page.press('Escape'); // the field goes back to its stored name
      await sleep(SAVE_MS);
      expect(!(await page.evaluate<boolean>(toast('Undone:'))), 'Ctrl+Z in a role field undid a graph change');
      expect((await page.evaluate<string>(roleOf('E2E Insp one'))) === 'reason' && (await page.evaluate<boolean>(members(2))), 'Ctrl+Z in a role field changed the relation');
      await focusInspector();
      await undo();
      await page.waitFor(`${roleOf('E2E Insp one')} === 'cause'`, 'the old role name after Ctrl+Z');
      await redo();
      await page.waitFor(`${roleOf('E2E Insp one')} === 'reason'`, 'the new role name after Ctrl+Shift+Z');
      // A role picked from the suggestions (a pick, then the field's blur): one step, undone in one Ctrl+Z.
      await page.click('[aria-label="Role of E2E Insp fresh"]');
      await page.press('a', CTRL);
      await page.type('reas');
      await pickSuggestion(page, 'reason');
      await page.waitFor(`${roleOf('E2E Insp fresh')} === 'reason'`, 'the picked role');
      await focusInspector();
      await undo();
      await page.waitFor(`${roleOf('E2E Insp fresh')} === 'member'`, 'the picked role undone');
      await undo();
      await page.waitFor(`${roleOf('E2E Insp one')} === 'cause'`, 'the rename before it undone by the next Ctrl+Z');
      expect(await page.evaluate<boolean>(`!document.querySelector('.toast-error')`), 'a pick recorded the rename twice: the second Ctrl+Z was refused');
      await redo();
      await redo();
      await page.waitFor(`${roleOf('E2E Insp one')} === 'reason' && ${roleOf('E2E Insp fresh')} === 'reason'`, 'both renames redone');
      await page.click('[aria-label="Role of E2E Insp fresh"]');
      await page.press('a', CTRL);
      await page.type('member');
      await page.press('Escape'); // close the suggestions
      await page.press('Enter');
      await page.waitFor(`${roleOf('E2E Insp fresh')} === 'member'`, 'the role set back by hand');

      // A removed member, right after a rename (before the Inspector reloads), by a double-click:
      // one step, and Ctrl+Z puts it back under its new name. Then Ctrl+Y, Ctrl+Z.
      await page.doubleClick('[aria-label="Remove E2E Insp fresh"]');
      await page.waitFor(members(1), 'the member removed');
      await page.waitFor(toast('Removed “E2E Insp fresh” from the relation'), 'the toast');
      await undo();
      await page.waitFor(`${members(2)} && ${roleOf('E2E Insp fresh')} === 'member'`, 'the member back after Ctrl+Z, with its new role name');
      await sleep(SAVE_MS);
      expect(await page.evaluate<boolean>(`!document.querySelector('.toast-error')`), 'the double-click recorded two removals');
      expect(await page.evaluate<boolean>(toast('Undone: Removed “E2E Insp fresh”')), 'Ctrl+Z after the double-click undid something else');
      await page.press('y', CTRL);
      await page.waitFor(members(1), 'removed again after Ctrl+Y');
      await undo();
      await page.waitFor(members(2), 'back again');
      expect(await page.evaluate<boolean>(`!document.querySelector('.toast-error')`), 'an error was shown');

      // Another tab sends the relation to the Trash: this tab's undo of a removal is refused.
      if (target.openSecondTab) {
        await page.click('[aria-label="Remove E2E Insp fresh"]');
        await page.waitFor(members(1), 'the member removed');
        const second = await target.openSecondTab();
        try {
          await waitReady(second.page);
          await deleteNote(second.page, 'E2E Insp R');
          await second.page.waitFor(listLacks('E2E Insp R'), 'the relation deleted in the other tab');
        } finally {
          await second.close();
        }
        await selectNote(page, 'E2E Insp one'); // this tab is not told of the other's change: its list may still show the relation
        await undo();
        await expectNotice(page, 'Can’t undo the removal of “E2E Insp fresh”: it has changed since');
        await openTrash(page);
        await page.waitFor(trashHas('E2E Insp R'), 'the relation left in the Trash');
        await closeTrash(page);
        // This tab's list still counted the relation the other tab deleted (it isn't told of other
        // tabs' writes): the next flow's new note would then leave the count where it was.
        await reload(page);

        // The same for a member made as a new note: its refused redo leaves the note in the Trash too.
        await page.click('button', '+ Relation');
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === '' && document.querySelector('.inspector-pane')?.innerText.includes('+ Add node')`, 'the second relation');
        await page.click('.editor-pane .title-input');
        await page.type('E2E Insp S');
        await page.waitFor(listHas('E2E Insp S'), 'the second relation, titled');
        await addMember('E2E Insp late');
        await page.waitFor(`${members(1)} && ${listHas('E2E Insp late')}`, 'the new note as a member');
        await focusInspector();
        await undo();
        await page.waitFor(members(0), 'the new member taken back');
        await page.waitFor(listLacks('E2E Insp late'), 'its note in the Trash');
        const third = await target.openSecondTab();
        try {
          await waitReady(third.page);
          await deleteNote(third.page, 'E2E Insp S');
          await third.page.waitFor(listLacks('E2E Insp S'), 'the second relation deleted in the other tab');
        } finally {
          await third.close();
        }
        await redo();
        await expectNotice(page, 'Can’t redo adding “E2E Insp late”: it has changed since');
        await reload(page); // the list as the database has it, not as this tab last heard
        expect(await page.evaluate<boolean>(listLacks('E2E Insp late')), 'the refused redo brought the note back from the Trash');
        await openTrash(page);
        await page.waitFor(`${trashHas('E2E Insp late')} && ${trashHas('E2E Insp S')}`, 'the note and the relation left in the Trash');
        await closeTrash(page);
      }
    },
  },
  {
    id: 'F49',
    name: 'graph undo on the whiteboard: adding a card, moving it (twice in a row too) and removing it with Delete, each undone and redone with the keys; another tab’s move is refused',
    platforms: BOTH,
    needs: ['F16'],
    async run(target) {
      const { page } = target;
      const T = 'E2E Board undo';
      const undo = () => page.press('z', CTRL);
      const redo = () => page.press('z', CTRL | SHIFT);
      type Box = { x: number; y: number; w: number; h: number };
      const near = (c: Box | null, p: { x: number; y: number }) => !!c && Math.abs(c.x - p.x) < 4 && Math.abs(c.y - p.y) < 4;
      const at = async (p: Box, what: string) =>
        (await eventually(() => card(page, T), (c) => near(c, p), (c) => `${what}: the card is at ${JSON.stringify(c)}, not ${JSON.stringify(p)}`))!;
      const onBoard = await cardExpr(T);
      /** The card's title: a click there selects it, and Ctrl+Z is the graph's (a card isn't a text field). */
      const grip = (c: Box) => ({ x: c.x + c.w / 2, y: c.y + 12 });
      const moveBy = async (dx: number, dy: number) => {
        const c = (await card(page, T))!;
        await page.pointerDrag(grip(c), { x: grip(c).x + dx, y: grip(c).y + dy });
        return at({ ...c, x: c.x + dx, y: c.y + dy }, `moved by ${dx},${dy}`);
      };

      await newNote(page, T);
      await showWhiteboard(page);
      const back = await toBareBoard(page);
      await dropOnBoard(page, T, { x: -60, y: 140 });
      const p0 = (await card(page, T))!;
      // The add: the focus is in the title still, so a click on the card first.
      await page.clickAt(grip(p0));
      await undo();
      await page.waitFor(`!(${onBoard})`, 'the added card taken off by Ctrl+Z');
      await redo();
      await at(p0, 'the add redone');

      // A move, undone and redone.
      await page.clickAt(grip(p0));
      const p1 = await moveBy(90, -40);
      await undo();
      await at(p0, 'the move undone');
      await redo();
      await at(p1, 'the move redone');
      // Two moves in a row: each Ctrl+Z goes back one.
      const p2 = await moveBy(40, 0);
      await moveBy(0, 40);
      await undo();
      await at(p2, 'the second move undone');
      await undo();
      await at(p1, 'the first move undone');

      // Delete on the focused card: gone, with a toast; back where it was, gone again with Ctrl+Y.
      await page.clickAt(grip(p1));
      await page.press('Delete');
      await page.waitFor(`!(${onBoard})`, 'the card removed by Delete');
      await page.waitFor(`document.querySelector('.toast:not(.toast-error)')?.textContent.includes('Removed “${T}” from the board')`, 'the removal toast');
      await undo();
      await at(p1, 'the removal undone');
      await page.press('y', CTRL);
      await page.waitFor(`!(${onBoard})`, 'the removal redone by Ctrl+Y');
      await undo();
      await at(p1, 'the removal undone again');
      expect(await page.evaluate<boolean>(`!document.querySelector('.toast-error')`), 'an error was shown');

      // Another tab moves the card: this tab's undo of its first move is refused, and the other move stays.
      if (target.openSecondTab) {
        const second = await target.openSecondTab();
        let moved: Box;
        try {
          await waitReady(second.page);
          await showWhiteboard(second.page);
          const c = (await eventually(() => card(second.page, T), Boolean, () => 'the card in the other tab'))!;
          const hold = await holdOf(second.page, T);
          expect(near(hold.card, c), `the card in the other tab is in view: ${JSON.stringify(c)}, then ${JSON.stringify(hold.card)}`);
          await second.page.pointerDrag(hold.grip, { x: hold.grip.x - 70, y: hold.grip.y });
          moved = { ...c, x: c.x - 70 };
          await eventually(() => card(second.page, T), (n) => near(n, moved), (n) => `the move in the other tab: ${JSON.stringify(n)}, not ${JSON.stringify(moved)}`);
          // Showing the move isn't having stored it. This tab's undo is refused only once the store
          // has it, and a reload shows only what the store has, at the same view.
          await reload(second.page);
          await showWhiteboard(second.page);
          await eventually(() => card(second.page, T), (n) => near(n, moved), (n) => `the other tab’s move stored: the card is at ${JSON.stringify(n)}, not ${JSON.stringify(moved)} (it was at ${JSON.stringify(c)})`);
        } finally {
          await second.close();
        }
        await page.clickAt(grip(p1)); // this tab isn't told of the other's move: the card still shows at p1
        await undo();
        await expectNotice(page, `Can’t undo the move of “${T}”: it has changed since`);
        await reload(page);
        await showWhiteboard(page);
        await at(moved, 'the other tab’s move kept');
      }
      await back();
    },
  },
  {
    id: 'F50',
    name: 'whole-board loading: on the desktop, opening the board and the reload after a move are one store request each, not a few per card; cards, the automatic hub and its spokes come back after a reload',
    platforms: BOTH,
    needs: ['F13', 'F16'],
    async run({ page }) {
      const T = 'E2E Board load';
      await newNote(page, T);
      await showWhiteboard(page);
      await dropOnBoard(page, T, { x: 120, y: -120 });
      await eventually(() => card(page, T), Boolean, () => 'the dropped card');
      // E2E Alpha (F16) and E2E Beta in F13's 3-slot relation: an automatic hub with spokes.
      if (!(await card(page, 'E2E Beta'))) await dropOnBoard(page, 'E2E Beta', { x: -120, y: 120 });
      await eventually(() => card(page, 'E2E Beta'), Boolean, () => 'E2E Beta on the board');
      /** What the board draws: card and hub names (automatic ones marked), and how many edges. */
      const drawn = `JSON.stringify({
        nodes: [...document.querySelectorAll('.board-node')].map((n) => (n.classList.contains('auto') ? 'auto:' : '') + n.querySelector('.card-title, .hub-label')?.textContent).sort(),
        edges: document.querySelectorAll('.canvas-edges .edge').length,
      })`;
      await sleep(SAVE_MS);
      const before = await page.evaluate<string>(drawn);
      const shown = JSON.parse(before) as { nodes: string[]; edges: number };
      expect(shown.nodes.length >= 3 && shown.nodes.some((n) => n.startsWith('auto:')) && shown.edges >= 2, `the board F13 and F16 leave, with an automatic hub: ${before}`);

      // The desktop store's requests, as the app sends them (src/store/tauriTransport.ts). Tauri's
      // invoke can't be replaced (it is defined read-only), but each call is a fetch of its ipc:
      // protocol with the command's arguments as JSON; a check that sees none fails below.
      const desktop = await page.evaluate<boolean>(`!!window.__TAURI_INTERNALS__`);
      if (desktop) {
        await page.evaluate(`(() => {
          if (window.__e2eStoreOps) return;
          window.__e2eStoreOps = [];
          const fetch = window.fetch.bind(window);
          window.fetch = (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.endsWith('/store_call') && typeof init?.body === 'string') window.__e2eStoreOps.push(JSON.parse(JSON.parse(init.body).request).op);
            return fetch(input, init);
          };
        })()`);
        const ops = () => page.evaluate<string[]>(`window.__e2eStoreOps.splice(0)`);
        /**
         * The board is one queryBoard. Other reads don't grow with the cards: the view list, and the
         * selected note (one getEntities). Before T1.11, each card took a getEntities and a queryRelations.
         */
        const oneRequest = (list: string[]) =>
          list.filter((op) => op === 'queryBoard').length === 1 &&
          list.filter((op) => op === 'getEntities').length <= 1 &&
          !list.includes('queryRelations') &&
          !list.includes('queryPlacements');

        await showEditor(page);
        await sleep(SAVE_MS);
        await ops();
        await showWhiteboard(page);
        await page.waitFor(`${drawn} === ${JSON.stringify(before)}`, 'the board drawn again');
        await sleep(SAVE_MS);
        const opening = await ops();
        expect(oneRequest(opening), `opening the board: ${JSON.stringify(opening)}`);

        // A move is a write, and every write reloads the open board.
        const { grip, card: c } = await holdOf(page, T);
        await page.pointerDrag(grip, { x: grip.x + 30, y: grip.y + 30 });
        await eventually(() => card(page, T), (n) => !!n && Math.abs(n.x - c.x - 30) < 4, () => 'the card moved');
        await sleep(SAVE_MS * 2);
        const moving = await ops();
        // The write reads the card it changes before its commit. After it every open pane reloads,
        // a fixed few requests: the board (one queryBoard), the Inspector (the selected note and
        // its relations: getEntities, queryRelations) and the list (listSummaries, getEntities).
        const after = moving.slice(moving.lastIndexOf('commit') + 1);
        const count = (op: string) => after.filter((o) => o === op).length;
        expect(
          moving.includes('commit') && count('queryBoard') === 1 && count('queryPlacements') === 0 && count('queryRelations') <= 1 && count('getEntities') <= 2,
          `a move, then the reloads: ${JSON.stringify(moving)}`,
        );
      }

      await reload(page);
      await showWhiteboard(page);
      await page.waitFor(`${drawn} === ${JSON.stringify(before)}`, `the same board after a reload (was ${before})`);
    },
  },
  {
    id: 'F51',
    name: 'view settings (T1.8): the app reopens on the view it was left on, the whiteboard at the pan and zoom it was left at, after a reload and another; panning writes nothing to the graph',
    platforms: BOTH,
    needs: ['F16'],
    async run({ page }) {
      const BOARD = `!!document.querySelector('.canvas-viewport')`;
      /** Where the board is: its world's transform and the zoom shown. */
      const at = `JSON.stringify({ world: document.querySelector('.canvas-world')?.style.transform, zoom: document.querySelector('.zoom-level')?.textContent })`;
      await showWhiteboard(page);
      await eventually(() => card(page, 'E2E Alpha'), Boolean, () => 'E2E Alpha on the board (F16)');

      // On the desktop, what the store is asked while panning (as in F50).
      const desktop = await page.evaluate<boolean>(`!!window.__TAURI_INTERNALS__`);
      if (desktop) {
        await page.evaluate(`(() => {
          if (window.__e2eStoreOps) return;
          window.__e2eStoreOps = [];
          const fetch = window.fetch.bind(window);
          window.fetch = (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (url.endsWith('/store_call') && typeof init?.body === 'string') window.__e2eStoreOps.push(JSON.parse(JSON.parse(init.body).request).op);
            return fetch(input, init);
          };
        })()`);
        await sleep(SAVE_MS);
        await page.evaluate(`window.__e2eStoreOps.splice(0)`);
      }

      // Zoom out twice and pan by dragging bare board.
      await page.click('[aria-label="Zoom out"]');
      await page.click('[aria-label="Zoom out"]');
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
      const start = await page.evaluate<string>(at);
      await page.pointerDrag(empty, { x: empty.x + 90, y: empty.y + 50 });
      await page.waitFor(`${at} !== ${JSON.stringify(start)}`, 'the board panned');
      await sleep(SAVE_MS);
      const left = await page.evaluate<string>(at);
      expect(!JSON.parse(left).zoom.includes('100%'), `zoomed out: ${left}`);

      if (desktop) {
        const ops = await page.evaluate<string[]>(`window.__e2eStoreOps.splice(0)`);
        // A view setting is no graph write: no commit, so nothing reloads the board or the list.
        expect(ops.includes('setUiState') && !ops.includes('commit') && !ops.includes('queryBoard') && !ops.includes('listSummaries'), `panning and zooming asked the store: ${JSON.stringify(ops)}`);
      }

      // The app opens on the board, where it was: without a click on Whiteboard.
      await reload(page);
      await page.waitFor(BOARD, 'the whiteboard shown after a reload');
      await page.waitFor(`${at} === ${JSON.stringify(left)}`, `the same pan and zoom after a reload (was ${left})`);
      // Reading the settings at start writes nothing over them: a second reload is the same.
      await reload(page);
      await page.waitFor(BOARD, 'the whiteboard shown after a second reload');
      await page.waitFor(`${at} === ${JSON.stringify(left)}`, `the same pan and zoom after a second reload (was ${left})`);

      // The editor, then a reload right away: the switch is written as the page goes.
      await showEditor(page);
      await reload(page);
      await sleep(SAVE_MS);
      expect(!(await page.evaluate<boolean>(BOARD)), 'the editor shown after a reload');
      await showWhiteboard(page);
      await page.waitFor(`${at} === ${JSON.stringify(left)}`, `the board still where it was left (was ${left})`);
      await reload(page);
      await page.waitFor(BOARD, 'the whiteboard shown after a reload right after switching');
      // Leave the zoom as the other flows expect it.
      await page.click('.zoom-level');
      await page.waitFor(`document.querySelector('.zoom-level').textContent.includes('100%')`, 'zoom reset');
      await showEditor(page);
      await sleep(SAVE_MS);
    },
  },
  {
    id: 'F52',
    name: 'whiteboard: only what is near the view is drawn; a card scrolled away comes back where it was; one that is focused, or being dragged, stays',
    platforms: BOTH,
    needs: ['F16'],
    async run({ page }) {
      const ALPHA = 'E2E Alpha';
      const drawn = await cardExpr(ALPHA);
      await showWhiteboard(page);
      await eventually(() => card(page, ALPHA), Boolean, () => 'E2E Alpha on the board (F16)');
      await page.evaluate(`document.activeElement?.blur()`);
      const middle = await page.evaluate<{ x: number; y: number }>(`(() => {
        const r = document.querySelector('.canvas-viewport').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      const AWAY = 6000;
      const scroll = (deltaY: number) => page.wheel(middle, deltaY);
      const isBack = (from: { x: number; y: number }, dx = 0, dy = 0) =>
        eventually(
          () => card(page, ALPHA),
          (c) => !!c && Math.abs(c.x - from.x - dx) < 2 && Math.abs(c.y - from.y - dy) < 2,
          (c) => `the card where it belongs: ${JSON.stringify(from)} + ${dx},${dy}, but ${JSON.stringify(c)}`,
        );

      const { card: start } = await holdOf(page, ALPHA);
      await scroll(AWAY);
      await page.waitFor(`!(${drawn})`, 'the card not drawn once it is far out of view');
      await scroll(-AWAY);
      await isBack(start);

      // The focused card keeps the focus, so the keyboard still works on it.
      const focused = `(document.activeElement?.closest('.board-node')?.textContent ?? '').includes(${JSON.stringify(ALPHA)})`;
      await page.evaluate(`[...document.querySelectorAll('.board-node')].find((n) => n.textContent.includes(${JSON.stringify(ALPHA)})).focus()`);
      await scroll(AWAY);
      await sleep(300);
      expect(await page.evaluate<boolean>(focused), 'the focused card kept the focus out of view');
      await page.evaluate(`document.activeElement.blur()`);
      await page.waitFor(`!(${drawn})`, 'the card not drawn once it lost the focus, out of view');
      await scroll(-AWAY);
      await isBack(start);

      // A drag goes on while the board scrolls under it: the card is under the pointer as at the press.
      const { grip } = await holdOf(page, ALPHA);
      await page.mouse('mouseMoved', grip, { button: 'none' });
      await page.mouse('mousePressed', grip);
      await page.mouse('mouseMoved', { x: grip.x + 15, y: grip.y + 10 });
      await isBack(start, 15, 10); // the press took hold of this card
      await page.evaluate(`document.activeElement?.blur()`); // held by the drag alone
      await scroll(AWAY);
      await sleep(300);
      expect(await page.evaluate<boolean>(drawn), 'the dragged card stayed drawn out of view');
      await page.mouse('mouseMoved', { x: grip.x + 30, y: grip.y + 20 });
      await isBack(start, 30, 20); // there with the pointer, the board still scrolled
      await page.mouse('mouseReleased', { x: grip.x + 30, y: grip.y + 20 });
      await sleep(SAVE_MS);
      await isBack(start, 30, 20);
      await page.press('z', CTRL);
      await scroll(-AWAY);
      await isBack(start);
      await sleep(SAVE_MS);
      await showEditor(page);
    },
  },
  {
    id: 'F91',
    name: 'graph undo takes the step asked for: not an older one when that step’s save fails, not a newer one made while it waits, not a second one on a second click of the toast; in a note, a move that fails leaves the typing',
    platforms: BOTH,
    async run({ page, platform }) {
      const [A, B, C, SRC, DEST] = ['E2E Asked A', 'E2E Asked B', 'E2E Asked C', 'E2E Asked from', 'E2E Asked to'];
      const undo = () => page.press('z', CTRL);
      /** Ctrl+Z still held down: the key as the system sends it again. */
      const held = () => page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: CTRL, autoRepeat: true });
      /** After a moment, so a second undo would show too: these are in the list, those are not. */
      const listIs = async (here: string[], gone: string[], what: string) => {
        await sleep(SAVE_MS);
        const names = await page.evaluate<string[]>(listNames);
        const wrong = [...here.filter((name) => !names.includes(name)), ...gone.filter((name) => names.includes(name))];
        expect(wrong.length === 0, `${what}: ${wrong.join(', ')} ${wrong.length === 1 ? 'is' : 'are'} not as expected`);
      };
      for (const title of [A, B, C]) await newNote(page, title);
      await sleep(SAVE_MS);
      await deleteNote(page, A);
      await page.waitFor(listLacks(A), 'A deleted');

      // The delete of B is still being written as Ctrl+Z is pressed, and fails: A stays deleted.
      let letGo = await holdWrites(page, platform);
      await deleteNote(page, B);
      await undo();
      await letGo(true);
      await expectNotice(page, WRITE_FAILED);
      await held();
      await listIs([B, C], [A], 'after Ctrl+Z of a delete that failed, still held');
      await undo(); // asked again
      await page.waitFor(listHas(A), 'A back');

      // C is deleted while Ctrl+Z still waits for the delete of B: neither comes back.
      letGo = await holdWrites(page, platform);
      await deleteNote(page, B);
      await undo();
      await deleteNote(page, C);
      await letGo();
      await page.waitFor(listLacks(C), 'B and C deleted');
      await listIs([A], [B, C], 'after Ctrl+Z, then another delete');
      // Pressed twice over a slow database, it goes back step by step.
      letGo = await holdWrites(page, platform);
      await undo();
      await undo();
      await letGo();
      await page.waitFor(listHas(B), 'B and C back');
      await listIs([A, B, C], [], 'after Ctrl+Z twice');

      // The toast’s Undo clicked twice undoes its own step.
      await deleteNote(page, A);
      await page.waitFor(listLacks(A), 'A deleted');
      await deleteNote(page, B);
      await page.waitFor(`document.querySelector('.toast:not(.toast-error)')?.textContent.includes(${JSON.stringify(B)})`, 'the toast for B');
      letGo = await holdWrites(page, platform);
      await page.click('.toast button', 'Undo');
      await page.click('.toast button', 'Undo');
      await letGo();
      await page.waitFor(listHas(B), 'B back');
      await listIs([B, C], [A], 'after two clicks on Undo');
      // And its Redo, then, with two deletes to redo: A’s only, not B’s as well.
      await undo();
      await page.waitFor(listHas(A), 'A back');
      await page.waitFor(`document.querySelector('.toast:not(.toast-error)')?.textContent.includes(${JSON.stringify(A)})`, 'the toast for A');
      letGo = await holdWrites(page, platform);
      await page.click('.toast button', 'Redo');
      await page.click('.toast button', 'Redo');
      await letGo();
      await page.waitFor(listLacks(A), 'A deleted again');
      await listIs([B, C], [A], 'after two clicks on Redo');

      // In a note: Ctrl+Z pressed while a move is being written, which fails, undoes nothing typed before.
      await newNote(page, DEST, 'target');
      await newNote(page, SRC, 'one');
      await focusBodyEnd(page);
      await page.press('Enter');
      await sleep(600);
      await page.type('two');
      await sleep(SAVE_MS);
      const lines = () => page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} p')].map((p) => p.textContent).join('|')`);
      await moveTo(page, 'two', DEST, async () => void (letGo = await holdWrites(page, platform)));
      await page.waitFor(`document.querySelector('${EDITOR}').contentEditable === 'false'`, 'the note held by the move');
      await undo();
      await letGo(true);
      await expectNotice(page, WRITE_FAILED);
      await sleep(SAVE_MS);
      expect((await lines()) === 'one|two', `after Ctrl+Z of a move that failed, the note reads ${await lines()}`);
      await listIs([B, C], [A], 'and no older delete is undone');
      await focusBodyEnd(page);
      await undo(); // pressed again, it is the typing’s
      await eventually(lines, (now) => now !== 'one|two', (now) => `Ctrl+Z pressed again left ${now}`);
    },
  },
];
