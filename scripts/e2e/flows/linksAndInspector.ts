// Inline linking, Inspector backlinks, relation upgrades, and N-ary links (F10–F15).

import { ALT, CTRL, SHIFT, sleep } from '../cdp';
import {
  BOTH,
  EDITOR,
  SAVE_MS,
  busyDatabase,
  clickLineEnd,
  clickUndo,
  closeTrash,
  deleteNote,
  eventually,
  expect,
  focusBodyEnd,
  holdRead,
  listHas,
  listLacks,
  listNames,
  newNote,
  openTrash,
  pickItem,
  pickSuggestion,
  reload,
  rightClickAt,
  rowCenter,
  selectNote,
  showEditor,
  waitReady,
  type Flow,
} from './helpers';
import { moveTo } from './movedBlocks';

export const linksAndInspectorFlows: Flow[] = [
  {
    id: 'F10',
    name: '[[ ]] links an existing note: a chip, and a backlink on the target',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Beta', 'beta body');
      await newNote(page, 'E2E Gamma');
      await focusBodyEnd(page);
      await page.type('see [[E2E Beta');
      await pickSuggestion(page, 'E2E Beta');
      await page.waitFor(`[...document.querySelectorAll('${EDITOR} .relation-chip')].some((c) => c.textContent.includes('E2E Beta'))`, 'the chip');
      await sleep(SAVE_MS);
      await selectNote(page, 'E2E Beta');
      await page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes('E2E Gamma')`, 'the backlink from Gamma');
    },
  },
  {
    id: 'F11',
    name: '[[ ]] creates a new note from the link menu',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Creator');
      await focusBodyEnd(page);
      await page.type('[[E2E Brand New');
      await pickSuggestion(page, 'E2E Brand New');
      await page.waitFor(listHas('E2E Brand New'), 'the new note in the list');
    },
  },
  {
    id: 'F12',
    name: 'chip click inspects the link; Ctrl+click opens the target',
    platforms: BOTH,
    needs: ['F10'],
    async run({ page }) {
      await selectNote(page, 'E2E Gamma');
      await page.click(`${EDITOR} .relation-chip`, 'E2E Beta');
      await page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes('+ Add node')`, 'the relation in the Inspector');
      await page.click(`${EDITOR} .relation-chip`, 'E2E Beta', { modifiers: CTRL });
      await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === 'E2E Beta'`, 'the target note opened');
    },
  },
  {
    id: 'F13',
    name: 'Inspector: + Add node upgrades the link, and a role can be renamed',
    platforms: BOTH,
    needs: ['F02', 'F10'],
    async run({ page }) {
      await selectNote(page, 'E2E Gamma');
      await page.click(`${EDITOR} .relation-chip`, 'E2E Beta');
      // The editor above the members can arrive after them and move what is about to be clicked.
      await page.waitFor(`!!document.querySelector('.inspector-editor .ProseMirror')`, 'the link in the Inspector, with its editor');
      await page.click('[aria-label="Node to add"]');
      await page.type('E2E Alpha');
      await pickSuggestion(page, 'E2E Alpha');
      await page.click('[aria-label="Role of the new node"]');
      await page.type('witness');
      await page.press('Escape'); // close the role suggestions
      await page.click('.add-member button[type="submit"]');
      await page.waitFor(`document.querySelectorAll('.inspector-pane .member-row').length === 3`, 'three members');
      await page.click('[aria-label="Role of E2E Alpha"]');
      await page.press('a', CTRL);
      await page.type('observer');
      await page.press('Enter');
      await sleep(SAVE_MS);
      await page.waitFor(`document.querySelector('[aria-label="Role of E2E Alpha"]')?.value === 'observer'`, 'the renamed role');
    },
  },
  {
    id: 'F14',
    name: 'Inspector: remove a member, then Undo',
    platforms: BOTH,
    needs: ['F13'],
    async run({ page }) {
      await page.waitFor(`document.querySelectorAll('.inspector-pane .member-row').length === 3`, 'the 3-member relation');
      await page.evaluate(`(() => {
        const row = [...document.querySelectorAll('.inspector-pane .member-row')].find((r) => r.textContent.includes('E2E Alpha'));
        row.querySelector('[title="Remove from relation"]').scrollIntoView();
      })()`);
      const remove = await page.evaluate<{ x: number; y: number }>(`(() => {
        const row = [...document.querySelectorAll('.inspector-pane .member-row')].find((r) => r.textContent.includes('E2E Alpha'));
        const r = row.querySelector('[title="Remove from relation"]').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await page.clickAt(remove);
      await page.waitFor(`document.querySelectorAll('.inspector-pane .member-row').length === 2`, 'two members');
      await clickUndo(page);
      await page.waitFor(`document.querySelectorAll('.inspector-pane .member-row').length === 3`, 'three members again');
    },
  },
  {
    id: 'F15',
    name: 'removing a chip deletes its bare link; Ctrl+Z restores it',
    platforms: BOTH,
    async run({ page }) {
      // The host's Inspector lists its outgoing links; undo history lives in this editor, so the
      // whole flow stays on the host (switching notes remounts the editor).
      const linked = `document.querySelector('.inspector-pane')?.innerText.includes('E2E Target')`;
      await newNote(page, 'E2E Target');
      await newNote(page, 'E2E Host');
      await focusBodyEnd(page);
      await page.type('[[E2E Target');
      await pickSuggestion(page, 'E2E Target');
      await page.waitFor(linked, 'the outgoing link in the Inspector');
      // Edits under 500 ms apart are one undo step (ProseMirror history); pause as a person would,
      // or Ctrl+Z would also undo inserting the chip.
      await sleep(SAVE_MS);
      await clickLineEnd(page, `${EDITOR} p`);
      // Picking a link inserts the chip and a space: the first Backspace deletes the space.
      await page.press('Backspace');
      await page.press('Backspace');
      await page.waitFor(`!document.querySelector('${EDITOR} .relation-chip')`, 'the chip removed');
      await page.waitFor(`!(${linked})`, 'the link gone after the save');
      await page.press('z', CTRL);
      await page.waitFor(`!!document.querySelector('${EDITOR} .relation-chip')`, 'the chip back after Ctrl+Z');
      await page.waitFor(linked, 'the link restored after the save');
    },
  },
  {
    id: 'F78',
    name: 'Inspector: a link’s member swapped for another note or a new one, and the link removed with ×; its [[ ]] in the open note follows, with undo in the note and from the toast; after a swap, Ctrl+Z never brings the old target back',
    platforms: BOTH,
    async run({ page }) {
      const PANE = '.inspector-pane';
      const chips = (label: string | null) =>
        page.waitFor(`(() => { const c = [...document.querySelectorAll('${EDITOR} .relation-chip')].map((n) => n.textContent); return ${label === null ? 'c.length === 0' : `c.length === 1 && c[0].includes(${JSON.stringify(label)})`}; })()`, label === null ? 'no chip in the note' : `the chip reading ${label}`);
      const row = (name: string) => page.waitFor(`[...document.querySelectorAll('${PANE} .member-name')].some((n) => n.textContent === ${JSON.stringify(name)})`, `the member ${name}`);
      const button = (name: string) => `${PANE} [aria-label=${JSON.stringify(name)}]`;
      // The editor above the members can arrive after them and move what is about to be clicked.
      const editorShown = () => page.waitFor(`!!document.querySelector('${PANE} .inspector-editor .ProseMirror')`, 'the Inspector’s editor');
      const text = () => page.evaluate<string>(`document.querySelector('${EDITOR}').innerText.replace(/\\s+/g, ' ').trim()`);
      const noError = async (when: string) => expect(!(await page.count('.toast-error')), `an error is shown ${when}`);

      await newNote(page, 'E2E Swap other');
      await newNote(page, 'E2E Swap first');
      await newNote(page, 'E2E Swap host');
      await focusBodyEnd(page);
      await page.type('see [[E2E Swap first');
      await pickSuggestion(page, 'E2E Swap first');
      await page.type(' end');
      await sleep(SAVE_MS);
      await page.click(`${EDITOR} .relation-chip`, 'E2E Swap first');
      await row('E2E Swap first');
      await editorShown();
      const relation = () => page.evaluate<string>(`document.querySelector('${PANE} .inspector-details code').textContent`);
      const id = await relation();

      // A role looks like a field before the mouse is on it; the note that holds the [[ ]] stays.
      const border = await page.evaluate<string>(`getComputedStyle(document.querySelector('${PANE} .role-input')).borderTopStyle`);
      expect(border === 'dashed', `a role's outline is ${border}`);
      expect(await page.evaluate(`document.querySelector(${JSON.stringify(button('Swap E2E Swap host'))}).disabled`), 'the end with the [[ ]] can be swapped');

      // Esc closes the picker, gives the focus back, and changes nothing.
      await page.click(button('Swap E2E Swap first'));
      await page.waitFor(`document.activeElement?.getAttribute('aria-label') === 'Swap E2E Swap first for'`, 'the picker, with the focus');
      await page.press('Escape');
      await page.waitFor(`document.activeElement?.getAttribute('aria-label') === 'Swap E2E Swap first'`, 'the focus back on the button');
      expect(!(await page.count(`${PANE} .member-row .node-picker`)), 'the picker is still open');

      // From the menu: the focus goes from the menu to the picker, which stays open.
      await rightClickAt(page, await page.center(`${PANE} .member-name`, 'E2E Swap first'));
      await pickItem(page, 'Swap for another note…');
      await page.waitFor(`document.activeElement?.getAttribute('aria-label') === 'Swap E2E Swap first for'`, 'the picker of the menu, with the focus');
      await sleep(200);
      expect((await page.count(`${PANE} .member-row .node-picker`)) === 1, 'the picker of the menu closed by itself');
      await page.press('Escape');

      // Typed just before, not saved yet: the swap takes it along.
      await clickLineEnd(page, `${EDITOR} p`);
      await page.type(' typed');
      await page.click(button('Swap E2E Swap first'));
      await page.type('E2E Swap other');
      await pickSuggestion(page, 'E2E Swap other');
      await chips('E2E Swap other');
      await row('E2E Swap other');
      expect((await text()).endsWith('end typed'), `the note reads ${await text()}`);
      await sleep(SAVE_MS);
      await selectNote(page, 'E2E Swap other');
      await page.waitFor(`document.querySelector('${PANE}')?.innerText.includes('E2E Swap host')`, 'the backlink on the new note');
      await selectNote(page, 'E2E Swap first');
      await page.waitFor(`!document.querySelector('${PANE}')?.innerText.includes('E2E Swap host')`, 'no backlink on the old note');
      await selectNote(page, 'E2E Swap host');
      await page.click(`${EDITOR} .relation-chip`, 'E2E Swap other');
      await row('E2E Swap other');
      await editorShown();

      // In the note, Ctrl+Z takes what was typed since, then the swap; and forward again.
      await page.click(button('Swap E2E Swap other'));
      await page.type('E2E Swap made');
      await pickSuggestion(page, 'E2E Swap made');
      await chips('E2E Swap made');
      await page.waitFor(listHas('E2E Swap made'), 'the new note in the list');
      await sleep(SAVE_MS);
      await clickLineEnd(page, `${EDITOR} p`);
      await page.type('!');
      await sleep(SAVE_MS);
      await page.press('z', CTRL);
      await eventually(text, (t) => t.endsWith('typed'), (t) => `after the first Ctrl+Z the note reads ${t}`);
      await chips('E2E Swap made');
      await page.press('z', CTRL);
      await chips('E2E Swap other');
      await page.waitFor(listLacks('E2E Swap made'), 'the made note gone to the Trash');
      await page.press('z', CTRL | SHIFT);
      await chips('E2E Swap made');
      await page.waitFor(listHas('E2E Swap made'), 'the made note back');
      expect((await relation()) === id, 'the link has another id');

      // × takes the link out with its [[ ]], once however fast it is clicked; the text around it stays.
      await sleep(SAVE_MS);
      await page.evaluate(`(() => { const x = document.querySelector(${JSON.stringify(button('Remove the link to E2E Swap made'))}); x.click(); x.click(); })()`);
      await chips(null);
      await page.waitFor(`document.querySelector('${PANE}').innerText.includes('This link was removed')`, 'the Inspector saying so');
      expect(/^see end typed$/.test(await text()), `without its link the note reads ${await text()}`);
      await noError('after a double-click on ×');
      await clickUndo(page);
      await chips('E2E Swap made');
      await row('E2E Swap made');
      expect((await relation()) === id, 'the link came back with another id');
      await page.press('y', CTRL);
      await chips(null);
      await page.press('z', CTRL);
      await chips('E2E Swap made');

      // Nothing made a conflict copy, and it is all stored.
      await focusBodyEnd(page);
      await page.type('.');
      await sleep(SAVE_MS);
      await reload(page);
      await selectNote(page, 'E2E Swap host');
      await chips('E2E Swap made');
      expect(await page.evaluate(`${listNames}.then((names) => !names.some((name) => name.includes('conflict')))`), 'a conflict copy was made');

      // A line moved by the keys past the [[ ]], the link swapped, a change outside the note, Ctrl+Z in the note
      // (decision #137): the [[ ]] does not come back naming the old note.
      const lines = () => page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} p')].map((p) => p.textContent).filter(Boolean).join('|')`);
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('below');
      await sleep(SAVE_MS);
      await page.press('ArrowUp', ALT | SHIFT);
      await eventually(lines, (t) => t.startsWith('below|'), (t) => `after the move the note reads ${t}`);
      await sleep(SAVE_MS);
      await page.click(`${EDITOR} .relation-chip`, 'E2E Swap made');
      await row('E2E Swap made');
      await editorShown();
      await page.click(button('Swap E2E Swap made'));
      await page.type('E2E Swap other');
      await pickSuggestion(page, 'E2E Swap other');
      await chips('E2E Swap other');
      await row('E2E Swap other');
      await page.hover('.entity-row', 'E2E Swap first');
      await page.click('[aria-label="Pin E2E Swap first"]');
      await page.waitFor(`document.body.innerText.includes('Pinned “E2E Swap first”')`, 'the pin, a change outside the note');
      const moved = await lines();
      await clickLineEnd(page, `${EDITOR} p`);
      for (let i = 1; i <= 2; i++) {
        await page.press('z', CTRL);
        await sleep(SAVE_MS);
        await chips('E2E Swap other');
        expect((await lines()) === moved, `after Ctrl+Z ${i} the note reads ${await lines()}, not ${moved}`);
      }
      await reload(page);
      await selectNote(page, 'E2E Swap host');
      await chips('E2E Swap other');
      await page.click(`${EDITOR} .relation-chip`, 'E2E Swap other');
      await row('E2E Swap other');
      // Unpinned again: a pinned note stays at the top of the list, where later flows wait for their own.
      await page.hover('.entity-row', 'E2E Swap first');
      await page.click('[aria-label="Pin E2E Swap first"]');
      await page.waitFor(`document.body.innerText.includes('Unpinned “E2E Swap first”')`, 'the note unpinned');
      await noError('at the end');
    },
  },
  {
    id: 'F84',
    name: 'Inspector: a link with short notes, opened again, doesn’t move “+ Add node”, and going back to it before another link has loaded doesn’t show it as it was; typed in its notes while a save is slow, away and straight back, or in the centre and straight to the whiteboard, nothing is missing; and an editor that mounts long after the switch, or again after a restore, shows what is stored then',
    platforms: BOTH,
    async run(target) {
      const { page, platform } = target;
      await newNote(page, 'E2E Still target');
      await newNote(page, 'E2E Still other');
      await newNote(page, 'E2E Still host');
      await focusBodyEnd(page);
      for (const name of ['E2E Still target', 'E2E Still other']) {
        await page.type(`[[${name}`);
        await pickSuggestion(page, name);
        await sleep(SAVE_MS);
      }
      const openLink = () => page.click(`${EDITOR} .relation-chip`, 'E2E Still target');
      const editorShown = () => page.waitFor(`!!document.querySelector('.inspector-editor .ProseMirror')`, 'the Inspector’s editor');
      // The first open loads the editor's code, and may still move it: only a later one is measured.
      await openLink();
      await editorShown();
      await page.click('.inspector-pane .back-button');
      await page.waitFor(`!document.querySelector('.add-member')`, 'the note in the Inspector again');

      // Watched from inside the page, from before the click: where the button is when it first
      // appears (the editor mounts a moment after the pane does) and 500 ms later (a late editor above
      // it pushes it down about 300 ms in), and whether the editor was waited for at all. An unrelated
      // update can end that wait early, so the heights alone would sometimes pass.
      const seen = page.evaluate<{ loading: boolean; early: number; later: number }>(`new Promise((resolve, reject) => {
        const pane = document.querySelector('.inspector-pane');
        const top = () => pane.querySelector('.add-member button[type="submit"]')?.getBoundingClientRect().top;
        let loading = false;
        let found = false;
        const give = setTimeout(() => { watch.disconnect(); reject(new Error('no + Add node')); }, 8000);
        const watch = new MutationObserver(() => {
          loading ||= [...pane.querySelectorAll('.inspector-editor p')].some((p) => p.textContent === 'Loading…');
          if (found || top() === undefined) return;
          found = true;
          clearTimeout(give);
          const early = top();
          setTimeout(() => { watch.disconnect(); resolve({ loading, early, later: top() }); }, 500);
        });
        watch.observe(pane, { childList: true, subtree: true });
      })`);
      await openLink();
      const { loading, early, later } = await seen;
      expect(early === later, `+ Add node moved from ${early} to ${later} after it appeared`);
      expect(!loading, 'the link’s editor was loaded again: “Loading…” was shown');
      await editorShown();

      // To the other link and straight back while the database can’t answer: anything shown then is
      // from before, and may be out of date, which an editor, reading its note once, would keep.
      const first = await page.center(`${EDITOR} .relation-chip`, 'E2E Still target');
      const other = await page.center(`${EDITOR} .relation-chip`, 'E2E Still other');
      await busyDatabase(page, platform === 'browser' ? page : null, 1500);
      await page.clickAt(other);
      await page.clickAt(first);
      await sleep(200);
      expect(!(await page.count('.inspector-pane .relation-view')), 'the link is shown as it was before, while nothing can be loaded');
      await editorShown();

      // Typed in its notes while the database is busy, one save under way and the next waiting behind
      // it, then away and straight back: an editor mounted between the two would not have the second.
      const notes = '.inspector-editor .ProseMirror';
      const noteText = () => page.evaluate<string>(`document.querySelector('${notes}')?.textContent ?? ''`);
      await sleep(1500); // the database answers again
      await page.click(notes);
      // The store says what it wrote on a 0 ms timer. Said at once, a load that a save overtook is
      // dropped (reloader.ts); here it is said late, after that load is shown.
      const sayLate = () =>
        page.evaluate(`(() => {
          const later = window.setTimeout;
          window.e2eOnTime = () => void (window.setTimeout = later);
          window.setTimeout = (run, ms, ...rest) => later(run, ms === 0 ? 1500 : ms, ...rest);
        })()`);
      await sayLate();
      await busyDatabase(page, platform === 'browser' ? page : null, 3000);
      await page.type('typed');
      await sleep(SAVE_MS);
      await page.type(' on');
      await sleep(SAVE_MS);
      await page.clickAt(other);
      await page.clickAt(first);
      await sleep(3000); // past the hold: what is shown now is what stays
      await page.evaluate('window.e2eOnTime()');
      await editorShown();
      expect((await noteText()) === 'typed on', `back at the link, its notes read “${await noteText()}”, not “typed on”`);

      // The Inspector's editor reads the link as it mounts: after a switch to the whiteboard it shows what
      // the switch saved, though the Inspector's own copy, which the store here tells about only later, does
      // not. The clock is set back a day, so no time tells the older copy from the newer.
      const centreTitle = '.editor-pane .title-input';
      const inspectorTitle = '.inspector-editor .title-input';
      const shownInInspector = async (title: string, body: string, when: string) => {
        await editorShown();
        const read = [await page.evaluate<string>(`document.querySelector('${inspectorTitle}').value`), await noteText()];
        expect(read[0] === title && read[1] === body, `${when}, the Inspector reads title “${read[0]}” and notes “${read[1]}”, not “${title}” and “${body}”`);
      };
      const inCentre = async (title: string) => {
        await page.waitFor(`!document.querySelector('.inspector-editor') && document.querySelector('${centreTitle}')?.value === ${JSON.stringify(title)}`, 'the link in the centre');
        await sleep(SAVE_MS);
      };
      const typeOnInInspector = async () => {
        await page.click(inspectorTitle);
        await page.press('End');
        await page.type('?');
        await clickLineEnd(page, `${notes} p`);
        await page.type('!');
        await sleep(SAVE_MS);
      };
      const copies = async () => (await page.evaluate<string[]>(listNames)).filter((n) => n.includes('conflict copy')).length;
      const clockBack = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: '{ const now = Date.now; Date.now = () => now() - 86_400_000; }' });
      try {
        await reload(page);
        await selectNote(page, 'E2E Still host');
        const copiesBefore = await copies();
        await openLink();
        await editorShown();
        await page.click('.inspector-editor button', 'Open in editor ↗');
        await inCentre('');

        await sayLate();
        await page.click(centreTitle);
        await page.type('Still named');
        await focusBodyEnd(page);
        await page.type(' at once');
        await page.click('.view-switch button', 'Whiteboard');
        await editorShown();
        await page.evaluate('window.e2eOnTime()');
        await shownInInspector('Still named', 'typed on at once', 'after the switch');
        await typeOnInInspector();

        // The same from the list: Show on the whiteboard.
        await page.click('.view-switch button', 'Editor');
        await inCentre('Still named?');
        await sayLate();
        await page.click(centreTitle);
        await page.press('End');
        await page.type('+');
        await focusBodyEnd(page);
        await page.type(' again');
        await rightClickAt(page, await rowCenter(page, 'Still named?'));
        await pickItem(page, 'Show on the whiteboard');
        await editorShown();
        await page.evaluate('window.e2eOnTime()');
        await shownInInspector('Still named?+', 'typed on at once! again', 'shown on the whiteboard');
        await typeOnInInspector();

        // Reloaded and opened again: all of it is on the link itself, and nothing went to a copy.
        const title = 'Still named?+?';
        const body = 'typed on at once! again!';
        await reload(page);
        await page.click('.view-switch button', 'Editor');
        await selectNote(page, title);
        await eventually(
          () => page.evaluate<string>(`document.querySelector('${EDITOR}')?.textContent ?? ''`),
          (text) => text === body,
          (text) => `the link’s notes read “${text}”, not “${body}”`,
        );
        expect((await copies()) === copiesBefore, 'typing on made a conflict copy');

        // “← Back” shows the link as it is stored then: here another tab wrote it since, at the very same
        // time on the clock.
        if (platform === 'browser') {
          await focusBodyEnd(page);
          await page.type(' [[E2E Still other');
          await pickSuggestion(page, 'E2E Still other');
          await sleep(SAVE_MS);
          await page.click('.view-switch button', 'Whiteboard');
          await editorShown();
          await page.click(`${notes} .relation-chip`, 'E2E Still other');
          await page.waitFor(`!!document.querySelector('.inspector-pane .back-button')`, 'the link in the link’s notes');
          await sleep(SAVE_MS);
          const writtenAt = `new Promise((resolve, reject) => {
            const open = indexedDB.open('axiomforge');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const all = open.result.transaction('entities').objectStore('entities').getAll();
              all.onsuccess = () => { open.result.close(); resolve(all.result.find((e) => e.title === ${JSON.stringify(title)}).updatedAt); };
            };
          })`;
          const at = await page.evaluate<number>(writtenAt);
          const second = await target.openSecondTab!({ before: `Date.now = () => ${at};` });
          try {
            const tab = second.page;
            await waitReady(tab);
            // It opens on the whiteboard, whose code may not be there yet: showEditor would see no board.
            await tab.click('.view-switch button', 'Editor');
            await selectNote(tab, title);
            await eventually(
              () => tab.evaluate<string>(`document.querySelector('${EDITOR}')?.textContent ?? document.body.innerText.slice(0, 400)`),
              (text) => text.startsWith(body),
              (text) => `the second tab shows “${text}”, not the link`,
              10_000,
            );
            await focusBodyEnd(tab);
            await tab.type(' tied');
            await sleep(SAVE_MS);
          } finally {
            await second.close();
          }
          expect((await page.evaluate<number>(writtenAt)) === at, 'the other tab’s write got another time');
          await page.click('.inspector-pane .back-button');
          await editorShown();
          await eventually(noteText, (text) => text.endsWith(' tied'), (text) => `back at the link, its notes read “${text}”, without what the other tab wrote`);
        }
      } finally {
        await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: clockBack.identifier });
      }
      await reload(page); // the clock as it is again

      // The editor can mount long after the switch, and meanwhile the move of a line out of the link is
      // undone. Held here: React's next render, which it asks for through a message port; the store and
      // the editor on screen go on.
      const named = 'Still named?+?';
      await showEditor(page);
      await newNote(page, 'E2E Moved out');
      await selectNote(page, named);
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('leaving line');
      await sleep(SAVE_MS);
      // Counted from before the move, below the app: requests asked and not answered, link reads, writes.
      const linkId = await page.evaluate<string>(`document.querySelector('.inspector-pane .inspector-details code').textContent`);
      await page.evaluate(`(() => {
        const id = ${JSON.stringify(linkId)};
        const post = MessagePort.prototype.postMessage;
        window.e2eHeld = [];
        const asked = (window.e2eAsked = { open: 0, read: 0, written: 0, last: 0 });
        const ask = () => { asked.open++; asked.last = performance.now(); };
        const send = window.fetch;
        const { transaction } = IDBDatabase.prototype;
        const { get, put, add, delete: remove } = IDBObjectStore.prototype;
        if (window.__TAURI_INTERNALS__) {
          window.fetch = async (url, init) => {
            if (!String(url).includes('store_call')) return send(url, init);
            const request = JSON.parse(JSON.parse(init.body).request);
            ask();
            if (request.op === 'commit') asked.written++;
            const reply = await send(url, init).finally(() => asked.open--);
            if (request.op === 'getEntities' && request.ids.includes(id)) asked.read++;
            return reply;
          };
        } else {
          IDBDatabase.prototype.transaction = function (...args) {
            const opened = transaction.apply(this, args);
            ask();
            for (const end of ['complete', 'abort']) opened.addEventListener(end, () => asked.open--);
            return opened;
          };
          const writes = (write) => function (...args) { asked.written++; return write.apply(this, args); };
          Object.assign(IDBObjectStore.prototype, { put: writes(put), add: writes(add), delete: writes(remove) });
          IDBObjectStore.prototype.get = function (key) {
            const request = get.call(this, key);
            if (this.name === 'entities' && key === id) request.addEventListener('success', () => asked.read++);
            return request;
          };
        }
        window.e2eHold = () => {
          Object.assign(asked, { read: 0, written: 0 });
          MessagePort.prototype.postMessage = function (...message) { window.e2eHeld.push([this, message]); };
        };
        window.e2eRender = () => {
          window.fetch = send;
          IDBDatabase.prototype.transaction = transaction;
          Object.assign(IDBObjectStore.prototype, { get, put, add, delete: remove });
          MessagePort.prototype.postMessage = post;
          for (const [port, message] of window.e2eHeld) post.apply(port, message);
        };
      })()`);
      try {
        await moveTo(page, 'leaving line', 'E2E Moved out');
        // What reloads after the move has read before the renders are held, however slow it is.
        await page.waitFor('window.e2eAsked.written > 0 && !window.e2eAsked.open && performance.now() - window.e2eAsked.last > 500', 'the move stored, and the store quiet');
        await page.evaluate('window.e2eHold()');
        await page.click('.view-switch button', 'Whiteboard');
        await page.waitFor('window.e2eAsked.read > 0 && !window.e2eAsked.open && window.e2eHeld.length > 0', 'the switch’s read of the link, and a render waiting');
        // A write would bring reads and renders of its own.
        expect(!(await page.evaluate<number>('window.e2eAsked.written')), 'the store was written to before the undo');
        await clickUndo(page);
        await page.waitFor(`document.querySelector('${EDITOR}')?.textContent.includes('leaving line')`, 'the move undone, in the editor still on screen');
        expect(!(await page.count(notes)), 'the Inspector’s editor mounted before the move was undone');
      } finally {
        await page.evaluate('window.e2eRender()');
      }
      await editorShown();
      expect((await noteText()).includes('leaving line'), `mounted after the undo, the notes read “${await noteText()}”, without the line that came back`);
      // Deleted and restored while selected: the editor that comes back shows what is stored then, here a
      // title typed in another tab after the restore. A pin here is a write, so this tab reads again.
      if (platform !== 'browser') return;
      const togglePin = async (pinned: boolean) => {
        await page.hover('.entity-row', 'E2E Still target');
        await page.click('[aria-label="Pin E2E Still target"]');
        await page.waitFor(`!!document.querySelector('[aria-label="Pin E2E Still target"][aria-pressed="${pinned}"]')`, `the note ${pinned ? 'pinned' : 'unpinned'}`);
      };
      await reload(page);
      await showEditor(page);
      await selectNote(page, named);
      const twin = await target.openSecondTab!();
      try {
        const tab = twin.page;
        await waitReady(tab);
        await tab.click('.view-switch button', 'Editor');
        await deleteNote(tab, named);
        await tab.waitFor(listLacks(named), 'the link deleted in the other tab');
        await togglePin(true);
        await page.waitFor(`!!document.querySelector('.editor-pane .badge-deleted')`, 'the link deleted here');
        await page.click('.view-switch button', 'Whiteboard');
        await page.waitFor(`!!document.querySelector('.inspector-pane .badge-deleted')`, 'the removed link in the Inspector');
        await openTrash(tab);
        await tab.click(`[aria-label="Restore ${named}"]`);
        await closeTrash(tab);
        await selectNote(tab, named);
        await tab.click(centreTitle);
        await tab.press('End');
        await tab.type('~');
        await sleep(SAVE_MS);
      } finally {
        await twin.close();
      }
      await togglePin(false); // a pinned note stays at the top, where later flows wait for their own
      await editorShown();
      const restored = await page.evaluate<string>(`document.querySelector('${inspectorTitle}').value`);
      expect(restored === `${named}~`, `after the restore the Inspector reads title “${restored}”, not “${named}~”`);

      // Deleted in another tab, and this one not told: the editor that mounts finds the link deleted and is
      // not shown, though the Inspector's copy still has it. Restored, and this tab told, the editor comes.
      await showEditor(page);
      const away = await target.openSecondTab!();
      try {
        const tab = away.page;
        await waitReady(tab);
        await tab.click('.view-switch button', 'Editor');
        await deleteNote(tab, `${named}~`);
        await tab.waitFor(listLacks(`${named}~`), 'the link deleted in the other tab');
        await page.click('.view-switch button', 'Whiteboard');
        await page.waitFor(
          `!!document.querySelector('.inspector-editor') && !document.querySelector('.inspector-editor :is(p, .title-space, .title-input)')`,
          'the link found deleted as the editor mounted',
        );
        await openTrash(tab);
        await tab.click(`[aria-label="Restore ${named}~"]`);
        await closeTrash(tab);
        await selectNote(tab, `${named}~`); // listed again: the restore is written, and closing the tab can't cut it off
      } finally {
        await away.close();
      }
      await togglePin(true);
      await editorShown();
      await togglePin(false);
    },
  },
  {
    id: 'F88',
    name: 'A switch of the view gives way to typing: a title or notes typed while it saves or reads keep the view and are saved, typing before it doesn’t, the last switch asked for counts, and opening another note goes ahead',
    platforms: BOTH,
    async run({ page, platform }) {
      const NOTE = 'E2E Switch note';
      const OTHER = 'E2E Switch other';
      const HOLD_MS = 2000;
      await newNote(page, OTHER);
      await newNote(page, NOTE, 'start');
      await focusBodyEnd(page);
      await page.type(` [[${OTHER}`);
      await pickSuggestion(page, OTHER);
      await sleep(SAVE_MS);

      const centre = '.editor-pane';
      const inspector = '.inspector-editor';
      const valueOf = (selector: string) => page.evaluate<string>(`((e) => e?.value ?? e?.textContent ?? '')(document.querySelector('${selector}'))`);
      const typeTitle = async (pane: string, text: string) => {
        await page.click(`${pane} .title-input`);
        await page.press('End');
        await page.type(text);
      };
      const typeCentreNotes = async (text: string) => {
        await focusBodyEnd(page);
        await page.type(text);
      };
      const toBoard = () => page.click('.view-switch button', 'Whiteboard');
      const toEditor = () => page.click('.view-switch button', 'Editor');
      /** Runs `act` while the database answers nothing, then waits until it has answered and more. */
      const whileBusy = async (act: () => Promise<void>) => {
        await sleep(SAVE_MS);
        await busyDatabase(page, platform === 'browser' ? page : null, HOLD_MS);
        await act();
        await sleep(HOLD_MS + SAVE_MS / 2);
      };
      /** The view is still the one that was left, and what was typed there is in it. */
      const kept = async (view: 'editor' | 'whiteboard', selector: string, ending: string, what: string) => {
        expect(((await page.count('.canvas-viewport')) ? 'whiteboard' : 'editor') === view, `${what}: the view switched`);
        const value = await valueOf(selector);
        expect(value.endsWith(ending), `${what}: it reads “${value}”, not ending in “${ending}”`);
      };

      // Typed before the click: the switch goes ahead at once.
      await typeCentreNotes(' before');
      await toBoard();
      await page.waitFor(`!!document.querySelector('.canvas-viewport')`, 'the whiteboard, right after typing');
      await showEditor(page);

      // Nothing left to save, so the switch is waiting for its read.
      await whileBusy(async () => {
        await toBoard();
        await typeTitle(centre, ' one');
      });
      await kept('editor', `${centre} .title-input`, ' one', 'a title typed during the read');
      await whileBusy(async () => {
        await toBoard();
        await typeCentreNotes(' two');
      });
      await kept('editor', EDITOR, ' two', 'notes typed during the read');
      // Something to save first, so the switch is waiting for that.
      await whileBusy(async () => {
        await typeTitle(centre, ' three');
        await toBoard();
        await typeTitle(centre, ' four');
      });
      await kept('editor', `${centre} .title-input`, ' three four', 'a title typed during a slow save');
      await whileBusy(async () => {
        await typeCentreNotes(' five');
        await toBoard();
        await typeCentreNotes(' six');
      });
      await kept('editor', EDITOR, ' five six', 'notes typed during a slow save');

      // Show on the whiteboard reads twice, so it would come after the Editor tab asked for later.
      const note = await valueOf(`${centre} .title-input`);
      await whileBusy(async () => {
        await rightClickAt(page, await rowCenter(page, note));
        await pickItem(page, 'Show on the whiteboard');
        await toEditor();
      });
      await kept('editor', `${centre} .title-input`, note, 'the Editor tab after Show on the whiteboard');

      // The other way: the link open in the Inspector, typed in while a switch to the editor waits.
      await page.click(`${EDITOR} .relation-chip`, OTHER);
      await page.waitFor(`!!document.querySelector('${inspector} .ProseMirror')`, 'the Inspector’s editor');
      await page.click(`${inspector} button`, 'Open in editor ↗');
      await page.waitFor(`!document.querySelector('${inspector}')`, 'the link in the centre');
      await toBoard();
      await page.waitFor(`!!document.querySelector('${inspector} .ProseMirror')`, 'the link in the Inspector');
      await whileBusy(async () => {
        await toEditor();
        await typeTitle(inspector, 'late');
      });
      await kept('whiteboard', `${inspector} .title-input`, 'late', 'the Editor tab, then a title typed in the Inspector');
      await whileBusy(async () => {
        await page.click(`${inspector} button`, 'Open in editor ↗');
        await clickLineEnd(page, `${inspector} .ProseMirror p:last-of-type`);
        await page.type('inside');
      });
      await kept('whiteboard', `${inspector} .ProseMirror`, 'inside', '“Open in editor”, then notes typed in the Inspector');
      // Another note is opened all the same.
      await whileBusy(async () => {
        await page.click('.inspector-pane .member-name', OTHER);
        await typeTitle(inspector, ' more');
      });
      await kept('editor', `${centre} .title-input`, OTHER, 'another note opened, then typing in the Inspector');

      // A switch of the view gives way to typing in any editor, not only in the one it would open: here the
      // link shown in the Inspector, while the Editor tab would open the note.
      await selectNote(page, note);
      await page.click(`${EDITOR} .relation-chip`, OTHER);
      await page.waitFor(`!!document.querySelector('${inspector} .ProseMirror')`, 'the link beside its note');
      await toBoard();
      await page.waitFor(`!!document.querySelector('.canvas-viewport') && !!document.querySelector('${inspector} .ProseMirror')`, 'the same link on the whiteboard');
      await whileBusy(async () => {
        await toEditor();
        await typeTitle(inspector, ' still');
      });
      await kept('whiteboard', `${inspector} .title-input`, ' still', 'the Editor tab, then a title typed in another link');

      // All of it was saved.
      await reload(page);
      await showEditor(page);
      await selectNote(page, note);
      await eventually(() => valueOf(EDITOR), (text) => text.endsWith(' five six'), (text) => `the note reads “${text}” after a reload`);
      await selectNote(page, 'late more still');
      await eventually(() => valueOf(EDITOR), (text) => text === 'inside', (text) => `the link’s notes read “${text}” after a reload`);
    },
  },
  {
    id: 'F94',
    name: 'Clicks in quick succession open the last one clicked, also when an earlier read answers last: a row, a link and + Note',
    platforms: BOTH,
    async run({ page, platform }) {
      const [FROM, SLOW, LAST, GONE] = ['E2E Click from', 'E2E Click slow', 'E2E Click last', 'E2E Click gone'];
      await newNote(page, GONE, 'gone');
      await newNote(page, SLOW, 'slow');
      await newNote(page, LAST, 'last');
      await newNote(page, FROM, 'from');
      await focusBodyEnd(page);
      await page.type(` [[${SLOW}`);
      await pickSuggestion(page, SLOW);
      await sleep(SAVE_MS);

      const textOf = (selector: string) => page.evaluate<string>(`((e) => e?.value ?? e?.textContent.trim() ?? '')(document.querySelector('${selector}'))`);
      const clickRow = async (name: string) => page.clickAt(await rowCenter(page, name));
      /** The editor, the list and the Inspector are all on `title`. */
      const showing = async (title: string, when: string, name = title || 'Untitled Note') => {
        const now = [await textOf('.editor-pane .title-input'), await textOf('.entity-list .item-row.selected .entity-name'), await textOf('.inspected-name')];
        const expected = [title, name, name];
        expect(JSON.stringify(now) === JSON.stringify(expected), `${when}: editor, list and Inspector show ${JSON.stringify(now)}, not “${title}”`);
      };
      /** `first` asks for a note, its read held back; `then` asks for another, and once that is open the read arrives. */
      const overtaken = async (first: () => Promise<void>, then: () => Promise<void>, title: string, fail = false) => {
        await sleep(SAVE_MS);
        const letGo = await holdRead(page, platform);
        await first();
        await page.waitFor('window.e2eReadHeld', 'the first read held back');
        await then();
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === ${JSON.stringify(title)}`, `“${title}” open while the first read is held`);
        await letGo(fail);
        await sleep(SAVE_MS);
      };
      /** Typing at once goes into what was asked for last. */
      const typingGoesInto = async (title: string, text: string, name?: string) => {
        await focusBodyEnd(page);
        await page.type(text);
        await sleep(SAVE_MS);
        await showing(title, `after typing “${text}”`, name);
      };

      // A row, then another. What was typed just before is saved as usual.
      await focusBodyEnd(page);
      await page.type(' kept');
      await overtaken(() => clickRow(SLOW), () => clickRow(LAST), LAST);
      await showing(LAST, 'a row, then another row');
      await typingGoesInto(LAST, ' one');

      // A link in a note, followed, then a row.
      await selectNote(page, FROM);
      await overtaken(() => page.click(`${EDITOR} .relation-chip`, SLOW, { modifiers: CTRL }), () => clickRow(LAST), LAST);
      await showing(LAST, 'a link followed, then a row');
      await typingGoesInto(LAST, ' two');

      // A row, then + Note, which opens a note by another way than the others.
      await overtaken(() => clickRow(SLOW), () => page.click('button', '+ Note'), '');
      await showing('', 'a row, then + Note');
      await typingGoesInto('', 'three', 'three'); // an untitled note is named after its first line

      // Show on the whiteboard, whose read then fails, then a row: no error for a note no one waits for.
      await selectNote(page, FROM);
      const showSlow = async () => {
        await rightClickAt(page, await rowCenter(page, SLOW));
        await pickItem(page, 'Show on the whiteboard');
      };
      await overtaken(showSlow, () => clickRow(LAST), LAST, true);
      await showing(LAST, 'Show on the whiteboard, then a row');
      expect(!(await page.count('.toast-error')), `an error for the overtaken note: ${await textOf('.toast-error')}`);

      // + Note, its read held back, then a row.
      await selectNote(page, FROM);
      await overtaken(() => page.click('button', '+ Note'), () => clickRow(LAST), LAST);
      await showing(LAST, '+ Note, then a row');

      // A row, then the same note is deleted while its read waits: it stays deleted.
      const deleteGone = async () => {
        await rightClickAt(page, await rowCenter(page, GONE));
        await pickItem(page, 'Delete');
        await page.waitFor(listLacks(GONE), `"${GONE}" gone from the list`);
      };
      await overtaken(() => clickRow(GONE), deleteGone, LAST);
      await showing(LAST, 'a row, then that note deleted');

      // A read that fails: nothing changes, with an error only if the note is still asked for.
      await overtaken(() => clickRow(SLOW), () => clickRow(LAST), LAST, true);
      expect(!(await page.count('.toast-error')), `an error for the overtaken row: ${await textOf('.toast-error')}`);
      // The app logs the error it shows: that one line is expected.
      await page.evaluate(`(() => { const { error } = console; console.error = () => void (console.error = error); })()`);
      const fail = await holdRead(page, platform);
      await clickRow(SLOW);
      await page.waitFor('window.e2eReadHeld', 'the row’s read held back');
      await fail(true);
      await page.waitFor(`!!document.querySelector('.toast-error')`, 'the error of the read that failed');
      await showing(LAST, 'a row whose read failed');
      await page.click('.toast-error button', 'Dismiss');

      // Show on the whiteboard, then typing in the open note: the view stays, and the note.
      await selectNote(page, FROM);
      await overtaken(showSlow, () => typingGoesInto(FROM, ' more'), FROM);
      await showing(FROM, 'Show on the whiteboard, then typing');
      expect(!(await page.count('.canvas-pane')), 'the whiteboard came up over the note being typed in');

      await reload(page);
      await showEditor(page);
      const saved = async (title: string, ending: string) => {
        await selectNote(page, title);
        await eventually(() => textOf(EDITOR), (text) => text.endsWith(ending), (text) => `“${title}” reads “${text}” after a reload, not ending in “${ending}”`);
      };
      await saved(FROM, 'kept more');
      await saved(SLOW, 'slow');
      await saved(LAST, 'last one two');
    },
  },
];
