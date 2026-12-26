// Save durability, conflict handling, staging, and editor edge-case flows (F53–F61, F75).

import { isBody } from '../../../src/core/tiptap';
import { ALT, CTRL, SHIFT, sleep, type Page } from '../cdp';
import {
  BOTH,
  EDITOR,
  MENU,
  SAVE_MS,
  WRITE_FAILED,
  allowWrites,
  busyDatabase,
  card,
  chainRows,
  chipsAre,
  clickUndo,
  crashApp,
  deleteNote,
  deleteNotes,
  dropOnBoard,
  eventually,
  expect,
  expectNotice,
  failWrites,
  firstInList,
  focusBodyEnd,
  holdOf,
  listHas,
  listLacks,
  newNote,
  paste,
  pickSuggestion,
  placeCaret,
  reload,
  rowCenter,
  selectNote,
  showEditor,
  showWhiteboard,
  waitReady,
  writeRows,
  type Flow,
} from './helpers';

export const durabilityAndEditorFlows: Flow[] = [
  {
    id: 'F53',
    name: 'leaving a note right after typing is quick when it starts a chain of 1,000 untitled notes that link to each other, and nothing is lost; on the desktop, the save takes a few store requests, not one per note',
    platforms: BOTH,
    async run({ page }) {
      const rows = chainRows(1000);
      await writeRows(page, rows);
      try {
        await reload(page);
        await showEditor(page);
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
        }
        const shows = (name: string) => `document.querySelector(${JSON.stringify(EDITOR)})?.innerText.startsWith(${JSON.stringify(`${name}\n`)})`;
        const [first, other] = ['E2E Chain 0', 'E2E Chain 1'];
        const times: number[] = [];
        for (let round = 0; round < 3; round++) {
          // The save of the round before puts the first note at the top of the list. Until the list shows it
          // there, its row can move between being found and being clicked, and the click opens another note.
          if (round > 0) await page.waitFor(firstInList(first), 'the saved note at the top of the list');
          await page.clickAt(await rowCenter(page, first));
          await page.waitFor(shows(first), 'the first note of the chain open');
          await sleep(SAVE_MS);
          const at = await rowCenter(page, other);
          await focusBodyEnd(page);
          if (desktop) await page.evaluate(`window.__e2eStoreOps.length = 0`);
          // From the press on the other note until it shows: the save of the one being left comes first.
          await page.evaluate(`void (window.__e2eShown = new Promise((resolve) => addEventListener('pointerdown', () => {
            const start = performance.now();
            const look = () => (${shows(other)} ? resolve(performance.now() - start) : requestAnimationFrame(look));
            look();
          }, { once: true, capture: true })))`);
          await page.type(String(round));
          await page.clickAt(at);
          times.push(await page.evaluate<number>(`window.__e2eShown`));
          if (desktop) {
            await sleep(SAVE_MS);
            const ops = await page.evaluate<string[]>(`window.__e2eStoreOps.splice(0)`);
            const save = ops.slice(0, ops.indexOf('commit') + 1);
            expect(save.length > 0 && save.length <= 12, `leaving a note in a chain of 1,000 took ${save.length} store requests: ${JSON.stringify(save.slice(0, 20))}`);
          }
        }
        // It took 1,300 ms on the desktop when the save read the chain note by note; about 40 now.
        // The middle of three, and a wide margin: CI's machines are slow.
        const middle = [...times].sort((a, b) => a - b)[1];
        console.log(`    (leaving the note took ${times.map(Math.round).join(', ')} ms)`);
        expect(middle < 600, `leaving a note in a chain of 1,000 took ${times.map(Math.round).join(', ')} ms`);

        await reload(page);
        await page.clickAt(await rowCenter(page, first));
        await page.waitFor(shows(first), 'the first note of the chain open');
        expect(await page.evaluate<boolean>(`document.querySelector(${JSON.stringify(EDITOR)}).innerText.trim().endsWith('ordinary012')`), 'what was typed was saved');
      } finally {
        // Another flow's list has only what the flows made. First away from the notes that go.
        await newNote(page, 'E2E After the chain');
        await sleep(SAVE_MS);
        await writeRows(page, rows, true);
        await reload(page);
      }
    },
  },
  {
    id: 'F54',
    name: 'what was done on the whiteboard right before a reload is kept while the database is busy: a card’s move, its undo, the pan, and the view switched to, both ways',
    platforms: BOTH,
    needs: ['F02'],
    async run(target) {
      const { page } = target;
      const T = 'E2E Busy move';
      const BOARD = `!!document.querySelector('.canvas-viewport')`;
      const BUSY_MS = 1500;
      const world = `document.querySelector('.canvas-world')?.style.transform`;
      type Box = { x: number; y: number };
      const isAt = (p: Box, what: string) =>
        eventually(() => card(page, T), (c) => !!c && Math.abs(c.x - p.x) < 2 && Math.abs(c.y - p.y) < 2, (c) => `${what}: the card is at ${JSON.stringify(c)}, not ${JSON.stringify(p)}`);
      /** Nothing is left to save at the next start: the store has it all. */
      const landed = () =>
        eventually(
          () => page.evaluate<string[]>(`Object.keys(localStorage).filter((key) => key.startsWith('axiomforge:staged'))`),
          (keys) => keys.length === 0,
          (keys) => `still staged: ${JSON.stringify(keys)}`,
        );

      await newNote(page, T);
      await showWhiteboard(page);
      await dropOnBoard(page, T, { x: 40, y: 60 });
      await sleep(SAVE_MS);
      const second = target.openSecondTab ? await target.openSecondTab() : null;
      try {
        if (second) {
          await waitReady(second.page);
          await sleep(SAVE_MS);
        }
        /** Does `act` while the database is busy, and reloads at once. */
        const thenReload = async (act: () => Promise<void>) => {
          await busyDatabase(page, second?.page ?? null, BUSY_MS);
          await act();
          await reload(page);
        };

        const { grip, card: from } = await holdOf(page, T);
        await sleep(SAVE_MS); // a pan into view is kept
        const to = { x: from.x - 45, y: from.y + 35 };
        await thenReload(() => page.pointerDrag(grip, { x: grip.x - 45, y: grip.y + 35 }));
        await page.waitFor(BOARD, 'the whiteboard after a reload', 10_000);
        await isAt(to, 'moved right before a reload');
        await landed();
        await reload(page);
        await page.waitFor(BOARD, 'the whiteboard after another reload');
        await isAt(to, 'and after another reload');

        // Moved, then undone right before the reload.
        const again = await holdOf(page, T);
        await page.pointerDrag(again.grip, { x: again.grip.x + 45, y: again.grip.y });
        await isAt({ x: to.x + 45, y: to.y }, 'moved again');
        await sleep(SAVE_MS);
        await thenReload(() => page.press('z', CTRL));
        await page.waitFor(BOARD, 'the whiteboard after the undo', 10_000);
        await isAt(to, 'the undo right before a reload');
        await landed();

        // A pan, then the view, both ways.
        const { card: c } = await holdOf(page, T);
        let panned = '';
        await thenReload(async () => {
          const before = await page.evaluate<string>(world);
          await page.wheel({ x: c.x + 20, y: c.y + 30 }, 37);
          await page.waitFor(`${world} !== ${JSON.stringify(before)}`, 'the board panned');
          panned = await page.evaluate<string>(world);
        });
        await page.waitFor(BOARD, 'the whiteboard after the pan', 10_000);
        await page.waitFor(`${world} === ${JSON.stringify(panned)}`, `the pan right before a reload (${panned})`);
        await landed();
        await thenReload(async () => {
          await page.click('.view-switch button', 'Editor');
          await page.waitFor(`!(${BOARD})`, 'the editor');
        });
        await landed();
        await sleep(SAVE_MS);
        expect(!(await page.evaluate<boolean>(BOARD)), 'the editor, switched to right before a reload');
        await thenReload(async () => {
          await page.click('.view-switch button', 'Whiteboard');
          await page.waitFor(BOARD, 'the whiteboard');
        });
        await page.waitFor(BOARD, 'the whiteboard, switched to right before a reload', 10_000);
        await landed();
      } finally {
        await second?.close();
      }
      await showEditor(page);
      await sleep(SAVE_MS);
    },
  },
  {
    id: 'F55',
    name: 'two tabs: a title whose save failed never replaces the one the other tab saved since, when it is tried again or after a reload; typed again, it does',
    platforms: ['browser'],
    async run(target) {
      const { page } = target;
      const T = 'E2E Twin titles';
      const FIELD = '.editor-pane .title-input';
      const shows = (title: string) => `document.querySelector('${FIELD}')?.value === ${JSON.stringify(title)}`;
      const says = (text: string) => `document.querySelector('.toast-error')?.textContent.includes(${JSON.stringify(text)})`;
      /** Types at the end of the title. */
      const typeTitle = async (tab: Page, text: string) => {
        await tab.click(FIELD);
        await tab.press('End');
        await tab.type(text);
      };
      await newNote(page, T, 'start');
      await sleep(SAVE_MS);
      const second = await target.openSecondTab!();
      try {
        const tab = second.page;
        await waitReady(tab);
        await selectNote(tab, T);

        await failWrites(page);
        await typeTitle(page, 'X');
        await page.waitFor(says(WRITE_FAILED), 'the failed save of the title');
        await typeTitle(tab, 'Y');
        await tab.waitFor(listHas(`${T}Y`), 'the other tab’s title in its list');
        await allowWrites(page);
        await page.press('Tab'); // leaves the field: the failed save is tried again
        await page.waitFor(shows(`${T}Y`), 'the field showing the title the other tab saved');
        await page.waitFor(says(`“${T}X” wasn’t saved`), 'the notice about the title that was not saved');
        await page.waitFor(listHas(`${T}Y`), 'and the list too');

        // The same again, but the page goes while the database still refuses: the next start decides.
        await failWrites(page);
        await typeTitle(page, 'X');
        await page.waitFor(says(WRITE_FAILED), 'the second failed save');
        await typeTitle(tab, 'Z');
        await tab.waitFor(listHas(`${T}YZ`), 'the other tab’s second title');
        await reload(page);
        await selectNote(page, `${T}YZ`);

        // A failed title typed once more, letter for letter, is a new edit.
        await failWrites(page);
        await typeTitle(page, 'X');
        await page.waitFor(says(WRITE_FAILED), 'the third failed save');
        await typeTitle(tab, '!');
        await tab.waitFor(listHas(`${T}YZ!`), 'the other tab’s third title');
        await allowWrites(page);
        await page.press('a', CTRL);
        await page.type(`${T}YZX`);
        await page.waitFor(listHas(`${T}YZX`), 'the title typed again');
        await sleep(SAVE_MS);
      } finally {
        await second.close();
      }
      await reload(page);
      await selectNote(page, `${T}YZX`);
    },
  },
  {
    id: 'F56',
    name: 'an edit left staged that is damaged (cut off, or a web link the editor can’t draw) replaces nothing: the note and its link stay, a notice says so, the edit is in a new note, once, and every note opens',
    platforms: BOTH,
    async run({ page, platform }) {
      const [target, source, index] = ['E2E Damaged target', 'E2E Damaged source', 'E2E Damaged index'];
      const copy = `${source} (damaged edit)`;
      const typed = '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"typed before the crash';
      await newNote(page, target, 'target body');
      await newNote(page, source);
      await focusBodyEnd(page);
      await page.type(`Alpha body [[${target}]]`);
      await page.waitFor(chipsAre([target]), 'the chip');
      // The page shows no ids: a link to the note has its id.
      await newNote(page, index);
      await focusBodyEnd(page);
      await page.type(`[[${source}]]`);
      await page.waitFor(chipsAre([source]), 'the link to the note');
      const id = await page.evaluate<string>(`JSON.stringify(document.querySelector('${EDITOR}').editor.getJSON()).match(/"targetId":"([^"]+)"/)[1]`);
      await sleep(SAVE_MS);

      const key = platform === 'browser' ? 'axiomforge:staged:axiomforge' : 'axiomforge:staged:sqlite';
      // Cut off by the crash; and whole, but with a web link whose address is a number, which stopped the app (I-19).
      for (const left of [typed, `${typed}"},{"type":"text","text":"x","marks":[{"type":"link","attrs":{"href":42}}]}]}]}`]) {
        const staged = JSON.stringify({ [id]: { content: { value: left, at: Date.now() } } });
        await page.evaluate(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(staged)})`);
        await reload(page);
        await expectNotice(page, `An unsaved edit to “${source}” was damaged`);
        await selectNote(page, source);
        await page.waitFor(chipsAre([target]), 'the link, still there');
        expect((await page.text(EDITOR)).includes('Alpha body'), `the note reads ${JSON.stringify(await page.text(EDITOR))}`);
        await selectNote(page, target);
        await page.waitFor(`document.querySelector('.inspector-pane')?.textContent.includes(${JSON.stringify(source)})`, 'the link in the target’s Inspector');
        await selectNote(page, copy);
        await page.waitFor(`document.querySelector('${EDITOR} pre')?.textContent === ${JSON.stringify(left)}`, 'what is left of the edit, in its note');

        await reload(page);
        await page.waitFor(listHas(copy), 'the copy after another start');
        expect((await page.count('.toast-error')) === 0, 'the next start speaks of damage again');
        await deleteNotes(page, [copy]);
        expect(await page.evaluate(await listLacks(copy)), 'the edit was kept twice');
      }
    },
  },
  {
    id: 'F57',
    name: 'what the editor makes of pasted lists and links with odd attributes, and of a typed list number too long to be exact, is a body: it is saved and opens after a reload, and an edit to it cut off by a reload while the database is busy is saved into the note, with nothing called damaged',
    platforms: BOTH,
    async run(target) {
      const { page } = target;
      const title = 'E2E Pasted attributes';
      await newNote(page, title);
      await focusBodyEnd(page);
      // As a web page or another program puts them on the clipboard (I-22).
      const html = [
        '<ol start=""><li>One</li><li>Two</li></ol>',
        '<ol start="abc" type=""><li>Three</li></ol>',
        '<ol start="-3" style="list-style-type: lower-alpha"><li>Four</li></ol>',
        '<p><a href="https://example.com/a" title="2024" class="1" rel="true" target="false">site</a> <a href="https://example.com/b" title="">other</a></p>',
        '<pre><code class="language-">code</code></pre>',
        '<ul data-type="taskList"><li data-type="taskItem" data-checked="maybe"><p>task</p></li></ul>',
        '<h3>Heading</h3><p>end</p>',
      ].join('');
      await paste(page, { 'text/html': html, 'text/plain': 'One Two Three Four site other code task Heading end' });
      await page.waitFor(`document.querySelector('${EDITOR}').textContent.includes('Heading')`, 'the pasted blocks');
      await page.press('End');
      await page.press('Enter');
      await page.type('99999999999999999999. long');
      const json = () => page.evaluate<string>(`JSON.stringify(document.querySelector('${EDITOR}').editor.getJSON())`);
      const written = await json();
      expect(isBody(written), `the editor wrote a body that isBody refuses: ${written}`);
      const starts = (JSON.parse(written) as { content: Array<{ type: string; attrs?: { start?: unknown } }> }).content.filter((n) => n.type === 'orderedList').map((n) => n.attrs?.start);
      expect(JSON.stringify(starts) === JSON.stringify([1, 1, -3, 1e20]), `the lists start at ${JSON.stringify(starts)}: an empty or wordy start is 1`);
      await sleep(SAVE_MS);

      await reload(page);
      await selectNote(page, title);
      await page.waitFor(`document.querySelector('${EDITOR}').textContent.includes('long')`, 'the note after a reload');
      expect((await json()) === written, 'the note reads otherwise after a reload');

      // An edit cut off by a reload while the database is busy: staged, and saved at the next start.
      const second = target.openSecondTab ? await target.openSecondTab() : null;
      try {
        if (second) {
          await waitReady(second.page);
          await sleep(SAVE_MS);
        }
        await focusBodyEnd(page);
        await busyDatabase(page, second?.page ?? null, 1500);
        await page.type(' typed last');
        await reload(page);
      } finally {
        await second?.close();
      }
      await selectNote(page, title);
      await page.waitFor(`document.querySelector('${EDITOR}').textContent.includes('long typed last')`, 'the edit cut off by the reload, in the note', 10_000);
      await sleep(SAVE_MS);
      expect((await page.count('.toast-error')) === 0, `a notice: ${await page.text('.toast-error')}`);
      expect(await page.evaluate(await listLacks(`${title} (damaged edit)`)), 'the edit was called damaged and kept in a note of its own');
    },
  },
  {
    id: 'F58',
    name: 'a paste that ends in an empty line, list item, to-do or heading lands whole in a note that has text, is saved, and one undo takes it back; the hint is that of the block the cursor is in, also in an empty note',
    platforms: BOTH,
    async run({ page }) {
      const read = () =>
        page.evaluate<{ text: string; hints: string[] }>(`(() => {
          const pm = document.querySelector('${EDITOR}');
          return { text: pm.editor.getText({ blockSeparator: ' ' }).split(/\\s+/).filter(Boolean).join(' '), hints: [...pm.querySelectorAll('.is-empty')].map((n) => n.dataset.placeholder) };
        })()`);
      const shows = (what: string, text: string, hint: string) =>
        eventually(read, (r) => r.text === text && r.hints.length === 1 && r.hints[0].startsWith(hint), (r) => `${what}: the note reads ${JSON.stringify(r)}, not ${JSON.stringify({ text, hint })}`);
      const line = "Type '/' for commands";
      const PASTES: Array<[what: string, html: string, text: string, hint: string]> = [
        ['two lines and an empty one', '<p>one</p><p>two</p><p><br></p>', 'one two', line],
        ['a list with an empty last item', '<ul><li>one</li><li>two</li><li></li></ul>', 'one two', 'List'],
        ['a to-do list with an empty last item', '<ul data-type="taskList"><li data-type="taskItem"><p>one two</p></li><li data-type="taskItem"><p></p></li></ul>', 'one two', 'To-do'],
        ['text and an empty heading', '<p>one two three four five</p><h2></h2>', 'one two three four five', 'Heading 2'],
      ];
      for (const [what, html, text, hint] of PASTES) {
        const title = `E2E Paste ${what}`;
        await newNote(page, title, 'hi');
        await focusBodyEnd(page);
        await page.press('Enter');
        await shows('a new line', 'hi', line);
        await sleep(600); // undo groups what is done within half a second
        await paste(page, { 'text/html': html, 'text/plain': text });
        await shows(what, `hi ${text}`, hint);
        await page.press('z', CTRL);
        await shows(`${what}, undone`, 'hi', line);
        await page.press('y', CTRL);
        // Where the cursor goes is the editor's history's to say.
        await eventually(read, (r) => r.text === `hi ${text}`, (r) => `${what}, done again: ${JSON.stringify(r)}`);
        await sleep(SAVE_MS);
        await reload(page);
        await selectNote(page, title);
        await eventually(read, (r) => r.text === `hi ${text}`, (r) => `${what}, after a reload: ${JSON.stringify(r)}`);
      }

      await newNote(page, 'E2E Hints');
      await focusBodyEnd(page);
      await shows('an empty note', '', 'Start writing');
      await page.type('# ');
      await shows('a heading in an empty note', '', 'Heading 1');
      for (let i = 0; i < 3; i++) await page.press('Backspace'); // the first brings back the typed "# "
      await shows('an empty note again', '', 'Start writing');
      await page.type('- ');
      await shows('a list in an empty note', '', 'List');
      await page.type('a');
      expect((await read()).hints.length === 0, 'a hint beside text');
      await page.press('Enter');
      await shows('the next list item', 'a', 'List');
      await page.press('a', CTRL);
      await page.press('Backspace');
      await page.press('Backspace');
      await sleep(SAVE_MS);
    },
  },
  {
    id: 'F59',
    name: 'with every line of an empty note selected, a text, heading or list shortcut does its work and never freezes the app; what is typed over it is saved; deleting everything leaves plain lines only',
    platforms: BOTH,
    async run({ page }) {
      const read = () =>
        page.evaluate<{ kinds: string; range: string; text: string }>(`(() => {
          const { state } = document.querySelector('${EDITOR}').editor;
          const kinds = [];
          state.doc.forEach((node) => kinds.push(node.type.name + (node.childCount > 1 ? ' of ' + node.childCount : '')));
          return { kinds: kinds.join(', '), range: state.selection.from + '-' + state.selection.to, text: state.doc.textContent };
        })()`);
      const is = (what: string, want: Partial<{ kinds: string; range: string; text: string }>) =>
        eventually(read, (r) => Object.entries(want).every(([k, v]) => r[k as keyof typeof r] === v), (r) => `${what}: the note is ${JSON.stringify(r)}, not ${JSON.stringify(want)}`);
      const SHORTCUTS: Array<[what: string, key: string, modifiers: number, kinds: string]> = [
        ['text', '0', CTRL | ALT, 'paragraph, paragraph'],
        // A line follows a last block that is not text, so there is always one to go on in.
        ['headings', '2', CTRL | ALT, 'heading, heading, paragraph'],
        ['a list', '*', CTRL | SHIFT, 'bulletList of 2, paragraph'],
      ];
      for (const [what, key, modifiers, kinds] of SHORTCUTS) {
        const title = `E2E Blank ${what}`;
        await newNote(page, title);
        await focusBodyEnd(page);
        await page.press('Enter');
        await page.press('ArrowUp', SHIFT);
        await is('both blank lines selected', { kinds: 'paragraph, paragraph', range: '1-3' });
        await page.press(key, modifiers);
        await is(`blank lines into ${what}`, { kinds });
        await page.type('typed');
        await is(`typed over ${what}`, { text: 'typed' });
        await sleep(SAVE_MS);
        await reload(page);
        await selectNote(page, title);
        await is(`${what}, after a reload`, { text: 'typed' });
      }

      await newNote(page, 'E2E Delete All');
      await focusBodyEnd(page);
      await page.type('# one');
      await is('a heading', { kinds: 'heading, paragraph', text: 'one' });
      await focusBodyEnd(page);
      await page.press('Home', CTRL | SHIFT); // not Ctrl+A, which selects the document itself
      await eventually(read, (r) => r.range.startsWith('1-') && r.range !== '1-1', (r) => `everything selected: ${JSON.stringify(r)}`);
      await page.press('Delete');
      await eventually(read, (r) => r.text === '' && /^paragraph(, paragraph)*$/.test(r.kinds), (r) => `everything deleted: ${JSON.stringify(r)}`);
    },
  },
  {
    id: 'F60',
    name: 'undo of a move between notes: from the toast and from the list, with the other note open and the line edited there; into and out of a relation open in the Inspector; a list’s only item gets its list back; keys pressed at once go to the move, and then neither to typing from before it nor to an older change elsewhere; refused when the line was deleted since; no conflict copy',
    platforms: BOTH,
    async run({ page }) {
      const lines = () =>
        page.evaluate<string>(`[...document.querySelectorAll(${JSON.stringify(`${EDITOR} :is(p, h1, h2, h3, li)`)})].filter((e) => !e.matches('li p')).map((e) => e.tagName.toLowerCase() + ':' + e.textContent.trim()).join('|')`);
      const reads = (want: string, what: string) => eventually(lines, (l) => l === want, (l) => `${what}: ${l}, not ${want}`);
      const moveTo = async (start: string, target: string) => {
        await page.hover(`${EDITOR} p`, start);
        await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, `the handle of "${start}"`);
        await page.click('[aria-label="Drag to move block"]');
        await page.waitFor(`!!document.activeElement?.closest(${JSON.stringify(MENU)})`, 'the block menu, focused');
        await page.press('ArrowDown');
        await page.waitFor(`document.activeElement?.textContent.includes('Move to…')`, 'Move to… focused');
        await page.press('Enter');
        await page.waitFor(`document.activeElement?.matches('.move-picker-search')`, 'the search box focused');
        await page.type(target);
        await page.waitFor(`document.querySelector('${MENU} [role="option"][aria-selected="true"]')?.textContent.includes(${JSON.stringify(target)})`, 'the target offered first');
        await page.press('Enter');
        await page.waitFor(`document.querySelector('.toast:not(.toast-error)')?.textContent.startsWith(${JSON.stringify(`Moved to “${target}”`)})`, 'the message');
      };
      const idOfLine = (start: string) =>
        page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} p[data-block-id]')].find((p) => p.textContent.startsWith(${JSON.stringify(start)}))?.dataset.blockId ?? ''`);

      await newNote(page, 'E2E Back other', 'other');
      await newNote(page, 'E2E Back target', 'target');
      await newNote(page, 'E2E Back', 'one');
      await focusBodyEnd(page);
      await page.press('Enter');
      await page.type('two [[E2E Back other');
      await pickSuggestion(page, 'E2E Back other');
      await page.press('Enter');
      await page.type('three');
      await page.press('Enter');
      await page.type('- only');
      const ALL = 'p:one|p:two E2E Back other|p:three|li:only';
      const trailing = (l: string) => `${l}|p:`; // the empty line after a list
      await reads(trailing(ALL), 'the note');
      await sleep(SAVE_MS);
      const two = await idOfLine('two');

      // The toast's Undo and Redo.
      await moveTo('two', 'E2E Back target');
      await reads(trailing('p:one|p:three|li:only'), 'after the move');
      await clickUndo(page);
      await reads(trailing(ALL), 'after the toast’s Undo');
      expect((await idOfLine('two')) === two, 'the line came back with a new id');
      await page.waitFor(`document.querySelector('.inspector-pane')?.innerText.includes('E2E Back other')`, 'its link listed with the note again');
      await page.click('.toast button', 'Redo');
      await reads(trailing('p:one|p:three|li:only'), 'after the toast’s Redo');

      // From the list, with the other note open and the line edited there: both notes change, here at once.
      await selectNote(page, 'E2E Back target');
      await reads('p:target|p:two E2E Back other', 'the target');
      await placeCaret(page, 'two', 'start');
      await page.type('edited ');
      await sleep(SAVE_MS);
      await selectNote(page, 'E2E Back target'); // the focus goes to the list
      await page.press('z', CTRL);
      await reads('p:target', 'the open target after Ctrl+Z in the list');
      await focusBodyEnd(page);
      await page.type('!');
      await sleep(SAVE_MS);
      await selectNote(page, 'E2E Back');
      await reads(trailing('p:one|p:edited two E2E Back other|p:three|li:only'), 'the note, with the line as edited');

      // A list's only item: its list comes back around it.
      await moveTo('only', 'E2E Back target');
      await eventually(lines, (l) => !l.includes('only'), (l) => `the item left: ${l}`);
      await clickUndo(page);
      await reads(trailing('p:one|p:edited two E2E Back other|p:three|li:only'), 'the list back');

      // Into a relation open in the Inspector: its editor shows the line at once, and typing there saves in
      // place; undone from the note, the line leaves it again.
      const IN = '.inspector-pane .ProseMirror';
      const inspected = () => page.evaluate<string>(`document.querySelector(${JSON.stringify(IN)})?.textContent ?? ''`);
      await page.click(`${EDITOR} .relation-chip`);
      await page.waitFor(`!!document.querySelector('.inspector-pane .title-input')`, 'the link open in the Inspector');
      await page.click('.inspector-pane .title-input');
      await page.type('E2E Back link');
      await page.click(IN);
      await page.type('about ');
      await sleep(SAVE_MS);
      await moveTo('three', 'E2E Back link');
      await eventually(inspected, (t) => t === 'about three', (t) => `the Inspector after the move: ${t}`);
      await page.click(IN, 'three');
      await page.press('End');
      await page.type('!');
      await sleep(SAVE_MS);
      await eventually(inspected, (t) => t === 'about three!', (t) => `typed in the Inspector: ${t}`);
      await clickUndo(page);
      await eventually(inspected, (t) => t.trim() === 'about', (t) => `the Inspector after the undo: ${t}`);
      await reads(trailing('p:one|p:edited two E2E Back other|p:three!|li:only'), 'the line back, as typed on in the Inspector');

      // Three keys at once in the note: the move, and nothing more: not the typing before it, and never the delete
      // made in the list before all that, which can't be seen from here.
      await deleteNote(page, 'E2E Back other');
      await page.waitFor(listLacks('E2E Back other'), 'the other note deleted');
      await placeCaret(page, 'one', 'end');
      await page.type('?');
      await sleep(SAVE_MS);
      await moveTo('three', 'E2E Back target');
      await eventually(lines, (l) => l.startsWith('p:one?') && !l.includes('three'), (l) => `after the move: ${l}`);
      for (let i = 0; i < 3; i++) await page.press('z', CTRL);
      await eventually(lines, (l) => l.startsWith('p:one?|') && l.includes('|p:three!|li:only'), (l) => `after three Ctrl+Z: ${l}`);
      await sleep(SAVE_MS);
      expect(await page.evaluate<boolean>(listLacks('E2E Back other')), 'Ctrl+Z in the note brought back a note deleted in the list');

      // The moved line was deleted in the other note: refused, and it says so.
      await moveTo('three', 'E2E Back target');
      // The toast shows before the list re-sorts, and a click during the re-sort lands on the other row.
      await page.waitFor(firstInList('E2E Back target'), 'the target moved to the top of the list');
      await selectNote(page, 'E2E Back target');
      await reads('p:target!|p:three!', 'the target with the line');
      await placeCaret(page, 'three', 'end');
      await page.press('Home', SHIFT);
      await page.press('Backspace');
      await page.press('Backspace');
      await reads('p:target!', 'the line deleted there');
      await sleep(SAVE_MS);
      await selectNote(page, 'E2E Back target');
      await page.press('z', CTRL);
      await expectNotice(page, 'Can’t undo the move to “E2E Back target”: it has changed since');

      // All of it is stored, and no save was made from an old body.
      await reload(page);
      await selectNote(page, 'E2E Back target');
      await reads('p:target!', 'the target after a reload');
      await selectNote(page, 'E2E Back');
      await eventually(lines, (l) => l.startsWith('p:one?|p:edited two') && l.endsWith('|li:only|p:'), (l) => `the note after a reload: ${l}`);
      expect(await page.evaluate<boolean>(listLacks('E2E Back (conflict copy)')), 'a conflict copy of the note');
      expect(await page.evaluate<boolean>(listLacks('E2E Back link (conflict copy)')), 'a conflict copy of the relation');
      expect(await page.evaluate<boolean>(listLacks('E2E Back target (conflict copy)')), 'a conflict copy of the target');
    },
  },
  {
    id: 'F61',
    name: 'several blocks as one: selected with the mouse, or by ⋮⋮ and Shift+click past the open menu; dragged, turned into a list, duplicated and deleted from the menu, moved with Alt+Shift+↓ and into another note, each one undo step; ids and the link kept, after a reload too',
    platforms: BOTH,
    async run({ page }) {
      const GRIP = '[aria-label="Drag to move block"]';
      /** The note's blocks and list items; `*` marks the ones tinted as selected together. */
      const marked = () =>
        page.evaluate<string>(`[...document.querySelectorAll(${JSON.stringify(`${EDITOR} :is(p, h1, h2, h3, li)`)})].filter((e) => !e.matches('li p')).map((e) => (e.closest('.block-selected') ? '*' : '') + e.textContent.trim()).join('|').replace(/[|]+$/, '')`);
      const reads = (want: string, when: string) => eventually(marked, (l) => l === want, (l) => `${when}: ${l}, not ${want}`);
      const idsOf = (texts: string[]) =>
        page.evaluate<string[]>(`${JSON.stringify(texts)}.map((text) => [...document.querySelectorAll('${EDITOR} p')].find((p) => p.textContent.startsWith(text))?.dataset.blockId ?? '')`);
      const lineAt = (text: string, side: 'left' | 'right' | 'middle') =>
        page.evaluate<{ x: number; y: number }>(`(() => {
          const line = [...document.querySelectorAll('${EDITOR} p')].find((p) => p.textContent.startsWith(${JSON.stringify(text)}));
          const range = document.createRange();
          range.selectNodeContents(line);
          const r = range.getBoundingClientRect();
          const box = line.getBoundingClientRect();
          return { x: ${JSON.stringify(side)} === 'left' ? r.left + 1 : ${JSON.stringify(side)} === 'right' ? r.right - 1 : r.left + 12, y: box.top + box.height / 2 };
        })()`);
      /** The mouse pressed at the start of one line and released in another, as a user selects. */
      const selectLines = async (from: string, to: string) => {
        await sleep(600); // a second press in the same place any sooner is a double click, which selects by words
        const [a, b] = [await lineAt(from, 'left'), await lineAt(to, 'right')];
        await page.mouse('mouseMoved', a, { button: 'none' });
        await page.mouse('mousePressed', a);
        for (const step of [0.5, 1]) await page.mouse('mouseMoved', { x: a.x + (b.x - a.x) * step, y: a.y + (b.y - a.y) * step }, { buttons: 1 });
        await page.mouse('mouseReleased', b);
      };
      /** The pointer on a line, and its ⋮⋮. */
      const gripOf = async (text: string, modifiers = 0) => {
        const at = await lineAt(text, 'middle');
        // Two movements: the first one closes an open menu when Shift is held.
        for (const x of [at.x, at.x + 2]) await page.mouse('mouseMoved', { x, y: at.y }, { button: 'none', modifiers });
        await eventually(
          () => page.evaluate<number>(`(() => { const r = document.querySelector(${JSON.stringify(GRIP)})?.getBoundingClientRect(); return r ? r.top + r.height / 2 : -1; })()`),
          (y) => Math.abs(y - at.y) < 12,
          (y) => `the handle of "${text}" at ${at.y}, not ${y}`,
        );
        return page.center(GRIP);
      };
      const openMenu = async (text: string) => {
        await page.clickAt(await gripOf(text));
        await page.waitFor(`!!document.activeElement?.closest(${JSON.stringify(MENU)})`, 'the block menu, focused');
      };
      const undo = () => page.press('z', CTRL);

      await newNote(page, 'E2E Several target', 'target text');
      await newNote(page, 'E2E Several', 'one');
      await focusBodyEnd(page);
      for (const text of ['two [[E2E Several target', 'three', 'four', 'five']) {
        await page.press('Enter');
        await page.type(text);
        if (text.includes('[[')) await pickSuggestion(page, 'E2E Several target');
      }
      await sleep(SAVE_MS);
      const texts = ['one', 'two', 'three', 'four', 'five'];
      const ids = await idsOf(texts);
      const two = 'two E2E Several target';
      const start = `one|${two}|three|four|five`;
      expect(ids.every(Boolean), 'every line has a block id');

      // Selected with the mouse: tinted whole; ⋮⋮ on the last of them drags both, and they stay selected.
      await selectLines('two', 'three');
      await reads(`one|*${two}|*three|four|five`, 'two lines selected with the mouse');
      const below = await lineAt('five', 'right');
      const dragged = await page.html5Drag(await gripOf('three'), { x: below.x, y: below.y + 6 });
      expect(dragged === 'dropped', `the drag: ${dragged}`);
      await reads(`one|four|five|*${two}|*three`, 'after the drag');
      expect((await idsOf(texts)).join() === ids.join(), 'the dragged lines have other ids');
      expect(!(await page.evaluate<boolean>(`!!document.querySelector('.drag-count')`)), 'the drag’s label is still in the page');
      await undo();
      await eventually(marked, (l) => l.replaceAll('*', '') === start, (l) => `after undoing the drag: ${l}`);

      // ⋮⋮ on a line outside the selection acts on that line alone.
      await selectLines('two', 'three');
      await page.html5Drag(await gripOf('five'), await lineAt('one', 'left').then(({ x, y }) => ({ x, y: y - 8 })));
      await eventually(marked, (l) => l.replaceAll('*', '') === `five|one|${two}|three|four`, (l) => `one line dragged from outside the selection: ${l}`);
      await undo();
      await eventually(marked, (l) => l.replaceAll('*', '') === start, (l) => `after undoing that: ${l}`);

      // ⋮⋮ clicked, its menu open over the lines below; Shift held moves past it, and Shift+click takes all up to there.
      await openMenu('two');
      await page.clickAt(await gripOf('four', SHIFT), { modifiers: SHIFT });
      await reads(`one|*${two}|*three|*four|five`, 'after Shift+click');
      expect(!(await page.evaluate<boolean>(`!!document.querySelector(${JSON.stringify(MENU)})`)), 'the menu stayed open');
      // The menu is for all three. A link in one keeps Code off.
      await openMenu('three');
      await page.waitFor(`document.querySelector('${MENU} .block-menu-count')?.textContent === '3 blocks'`, 'the menu of 3 blocks');
      expect(await page.evaluate<boolean>(`document.querySelector('${MENU} [data-kind="code"]').disabled`), 'Code is offered for a line with a link');
      await page.click(`${MENU} [data-kind="numbered"]`);
      await page.waitFor(`document.querySelectorAll('${EDITOR} ol').length === 1 && document.querySelectorAll('${EDITOR} ol > li').length === 3`, 'one numbered list of the three');
      await reads(`one|*${two}|*three|*four|five`, 'the list');
      const items = await page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} ol > li')].map((li) => li.dataset.blockId).join()`);
      expect(items === ids.slice(1, 4).join(), `the items’ ids: ${items}, not ${ids.slice(1, 4).join()}`);
      await undo();
      await reads(`one|*${two}|*three|*four|five`, 'the list undone');
      expect((await idsOf(texts)).join() === ids.join(), 'the lines have other ids after the undo');

      // Duplicate, from the keyboard: the copies are selected, and the copied link gets one of its own.
      await openMenu('four');
      await page.press('Enter');
      await reads(`one|${two}|three|four|*${two}|*three|*four|five`, 'after Duplicate');
      await eventually(
        () => page.evaluate<string[]>(`[...document.querySelectorAll('${EDITOR} .relation-chip')].map((c) => c.dataset.relationId)`),
        (chips) => chips.length === 2 && chips[0] !== chips[1] && chips.every(Boolean),
        (chips) => `links after the duplicate: ${chips.join()}`,
        10_000,
      );
      // Delete removes the copies, whole; each is one undo.
      await page.press('Delete');
      await eventually(marked, (l) => l === start, (l) => `after Delete: ${l}`);
      await undo();
      await reads(`one|${two}|three|four|*${two}|*three|*four|five`, 'Delete undone');
      await undo();
      await reads(`one|*${two}|*three|*four|five`, 'Duplicate undone');

      // Alt+Shift+↓ moves them past the next line; Esc from the menu leaves them selected.
      await openMenu('two');
      await page.press('Escape');
      await page.press('ArrowDown', ALT | SHIFT);
      await reads(`one|five|*${two}|*three|*four`, 'after Alt+Shift+↓');
      await undo();
      await reads(`one|*${two}|*three|*four|five`, 'Alt+Shift+↓ undone');
      // Typed at once after the move, over the lines: the first Ctrl+Z gives them back, the second moves them back.
      await page.press('ArrowDown', ALT | SHIFT);
      await page.type('x');
      await reads('one|five|x', 'moved, then typed over');
      await undo();
      await reads(`one|five|*${two}|*three|*four`, 'the typing undone');
      await undo();
      await reads(`one|*${two}|*three|*four|five`, 'the move undone');
      // Enter goes on typing at the end of the last one.
      await page.press('Enter');
      await page.type('!');
      await reads(`one|${two}|three|four!|five`, 'Enter, then typing');
      await undo();
      await reads(start, 'the typing undone');
      await selectLines('two', 'four');
      await sleep(SAVE_MS);

      // Onto another note's row: all of them, and one Ctrl+Z brings them back where they were.
      const dropped = await page.html5Drag(await gripOf('three'), await rowCenter(page, 'E2E Several target'));
      expect(dropped === 'dropped', `the drag onto the row: ${dropped}`);
      await eventually(marked, (l) => l === 'one|five', (l) => `after the drag onto the row: ${l}`);
      await undo();
      await eventually(marked, (l) => l.replaceAll('*', '') === start, (l) => `the move undone: ${l}`);
      expect((await idsOf(texts)).join() === ids.join(), 'the lines came back with other ids');

      // Move to…, from the keyboard, with the last two.
      await selectLines('three', 'four');
      await openMenu('three');
      await page.press('ArrowDown');
      await page.press('Enter');
      await page.waitFor(`document.activeElement?.matches('.move-picker-search')`, 'the search box focused');
      await page.type('E2E Several tar');
      await page.waitFor(`document.querySelector('${MENU} [role="option"][aria-selected="true"]')?.textContent.includes('E2E Several target')`, 'the target offered first');
      await page.press('Enter');
      await eventually(marked, (l) => l === `one|${two}|five`, (l) => `after Move to…: ${l}`);
      await sleep(SAVE_MS);

      await reload(page);
      await selectNote(page, 'E2E Several');
      await reads(`one|${two}|five`, 'the note after a reload');
      await selectNote(page, 'E2E Several target');
      await reads('target text|three|four', 'the target after a reload');
      expect((await idsOf(['three', 'four'])).join() === ids.slice(2, 4).join(), 'the moved lines have other ids');
      expect(await page.evaluate<boolean>(listLacks('E2E Several (conflict copy)')), 'a conflict copy of the note');

      // A selection that runs on from a line's end, or to the next one's start: the line it starts in moves, the
      // end left behind comes back into it, and what is typed at once stays there.
      await newNote(page, 'E2E Several ends', 'aaa');
      await focusBodyEnd(page);
      for (const text of ['bbb', 'cccc', 'ddd']) {
        await page.press('Enter');
        await page.type(text);
      }
      const whole = 'aaa|bbb|cccc|ddd';
      const boundary: Array<[from: string, keys: Array<[string, number]>, typed: string]> = [
        ['End', [['ArrowRight', SHIFT], ['End', SHIFT]], 'aaa|cccc|bbbQ|ddd'],
        ['Home', [['ArrowDown', SHIFT]], 'aaa|cccc|Q|ddd'],
      ];
      for (const [from, keys, typed] of boundary) {
        await page.click(`${EDITOR} p`, 'bbb');
        await page.press(from);
        for (const [key, modifiers] of keys) await page.press(key, modifiers);
        await page.press('ArrowDown', ALT | SHIFT);
        await page.type('Q');
        await reads(typed, `${from}, a selection over the line’s edge, moved and typed over`);
        await undo();
        await undo();
        await reads(whole, 'both undone');
      }
    },
  },
  {
    id: 'F75',
    name: 'the app crashes while what was just typed is still unsaved: the error screen’s Reload keeps it, at once or once the screen says it is kept',
    platforms: BOTH,
    async run(target) {
      const { page } = target;
      const T = 'E2E Crash';
      await newNote(page, T, 'before');
      await sleep(SAVE_MS);
      const second = target.openSecondTab ? await target.openSecondTab() : null;
      try {
        if (second) {
          await waitReady(second.page);
          await sleep(SAVE_MS);
        }
        /** Types, crashes the app while the database is busy, and reloads from the error screen. */
        const crashAfter = async (text: string, beforeReload?: () => Promise<void>) => {
          await focusBodyEnd(page);
          await busyDatabase(page, second?.page ?? null, 2500);
          await page.type(text);
          await crashApp(page);
          await beforeReload?.();
          await page.click('[role="alert"] button', 'Reload');
          await sleep(300);
          await waitReady(page);
          await selectNote(page, T);
        };
        const reads = (text: string) =>
          eventually(() => page.text(EDITOR), (now) => now.trim() === text, (now) => `the note reads ${JSON.stringify(now)}, not ${JSON.stringify(text)}`);
        await crashAfter(' one');
        await reads('before one');
        await crashAfter(' two', () => page.waitFor(`document.querySelector('[role="alert"]').textContent.includes('latest edits are kept')`, 'the error screen to say the edits are kept', 10_000));
        await reads('before one two');
        expect(await page.evaluate<boolean>(listLacks(`${T} (conflict copy)`)), 'a conflict copy of the note');
      } finally {
        await second?.close();
      }
    },
  },
];
