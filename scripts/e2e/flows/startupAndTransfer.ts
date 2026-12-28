// Startup, backup/restore, Markdown export, and folder import flows (F01, F39–F41).

import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CTRL, sleep } from '../cdp';
import {
  BOTH,
  EDITOR,
  FOLDER_ROW,
  LIST_COUNT,
  SAVE_MS,
  cardExpr,
  chipsAre,
  chooseFolder,
  clickUndo,
  deleteNotes,
  dropOnBoard,
  emptyTrash,
  eventually,
  expect,
  expectNotice,
  focusBodyEnd,
  folderCenter,
  listHas,
  listLacks,
  listNames,
  newNote,
  reload,
  restoreBackup,
  selectNote,
  showEditor,
  showWhiteboard,
  waitReady,
  type Flow,
} from './helpers';

export const startupAndTransferFlows: Flow[] = [
  {
    id: 'F01',
    name: 'the app starts: list, editor/whiteboard switch, inspector',
    platforms: BOTH,
    async run({ page }) {
      await waitReady(page);
      for (const selector of ['.list-pane', '.view-switch', '.inspector-pane']) {
        expect(await page.count(selector), `${selector} is missing`);
      }
    },
  },
  {
    id: 'F39',
    name: 'Back up, lose everything, restore: the notes, their link and their whiteboard card come back; a damaged file or a full Trash changes nothing',
    platforms: BOTH,
    // Here, not with the later flows: a restore needs an empty graph, and it leaves one behind.
    needs: ['F01'],
    async run({ page, savedDir }) {
      const [target, source] = ['E2E Backup target', 'E2E Backup source'];
      const canRestore = `[...document.querySelectorAll('button')].some((b) => b.textContent.startsWith('Restore a backup'))`;
      await page.waitFor(canRestore, 'the restore button in an empty graph');
      await newNote(page, target, 'target body');
      expect(!(await page.evaluate(canRestore)), 'a restore is offered though there are notes');
      await newNote(page, source);
      await showWhiteboard(page);
      await dropOnBoard(page, target);
      await showEditor(page);
      await focusBodyEnd(page);
      await page.type(`[[${target}]]`);
      await page.waitFor(chipsAre([target]), 'the chip');
      await sleep(SAVE_MS);
      await page.type(' typed just before');
      await page.click('button', 'Back up…'); // before the save's debounce ends
      const files = () => readdirSync(savedDir);
      await eventually(async () => files(), (f) => f.length === 1 && f[0].endsWith('.json'), (f) => `saved files: ${f.join(', ') || 'none'}`);
      const file = join(savedDir, files()[0]);
      await page.waitFor(`/Backup saved to|Downloading/.test(document.querySelector('.toast')?.textContent ?? '')`, 'the message');
      const saved = readFileSync(file, 'utf8');
      expect(saved.includes('typed just before'), 'the backup misses what was typed right before it');

      // Lose everything. The open board must not keep the whiteboard the restore replaces.
      await showWhiteboard(page);
      await deleteNotes(page, [source, target]);
      await page.waitFor(canRestore, 'the restore button again');
      await restoreBackup(page, file);
      await expectNotice(page, 'The Trash still holds deleted items');
      await emptyTrash(page, [source, target]);
      const cut = join(savedDir, 'cut.json');
      writeFileSync(cut, saved.slice(0, saved.length / 2));
      await restoreBackup(page, cut);
      await expectNotice(page, 'not a complete AxiomForge backup');
      expect(await page.evaluate(canRestore), 'a damaged file put something in the list');

      // As if made on another machine: its whiteboard has an id of its own.
      const elsewhere = join(savedDir, 'elsewhere.json');
      writeFileSync(elsewhere, saved.replaceAll((JSON.parse(saved) as { views: Array<{ id: string }> }).views[0].id, 'E2E-OTHER-BOARD'));
      await restoreBackup(page, elsewhere);
      await page.waitFor(`document.querySelector('.toast')?.textContent.includes('Restored 2 notes and 1 relation')`, 'the message');
      await page.waitFor(await cardExpr(target), 'the card on the open board');
      for (const when of ['restored', 'reloaded']) {
        if (when === 'reloaded') await reload(page);
        await showEditor(page);
        await selectNote(page, source);
        await page.waitFor(chipsAre([target]), `the ${when} chip`);
        const body = await page.text(EDITOR);
        expect(body.includes('typed just before'), `the ${when} note reads ${JSON.stringify(body)}`);
        await page.click(`${EDITOR} .relation-chip`, target, { modifiers: CTRL });
        await page.waitFor(`document.querySelector('.editor-pane .title-input')?.value === ${JSON.stringify(target)}`, 'the linked note');
      }
      await showWhiteboard(page);
      await page.waitFor(await cardExpr(target), 'the card after a reload');

      await showEditor(page);
      await deleteNotes(page, [source, target]);
      await emptyTrash(page, [source, target]);
      for (const name of files()) rmSync(join(savedDir, name));
    },
  },
  {
    id: 'F40',
    name: 'Export… saves the notes as Markdown files in one .zip, with what was typed just before; with no notes it says so',
    platforms: BOTH,
    needs: ['F01'], // here for its empty graph, like F39
    async run({ page, savedDir }) {
      const [target, source] = ['E2E Export target', 'E2E Export source'];
      await page.waitFor(`[...document.querySelectorAll('.footer-button')].some((b) => b.textContent === 'Export…' && !b.disabled)`, 'the open store');
      await page.click('button', 'Export…');
      await expectNotice(page, 'There are no notes to export');
      const unasked = readdirSync(savedDir);
      expect(unasked.length === 0, `an empty export saved a file: ${unasked.join(', ')}`);
      await newNote(page, target, 'target body');
      await newNote(page, source);
      await focusBodyEnd(page);
      await page.type(`[[${target}]]`);
      await page.waitFor(chipsAre([target]), 'the chip');
      await page.type(' 2*3*4 typed just before');
      await page.click('button', 'Export…'); // before the save's debounce ends
      const files = await eventually(async () => readdirSync(savedDir), (f) => f.length === 1 && f[0].endsWith('.zip'), (f) => `saved files: ${f.join(', ') || 'none'}`);
      await page.waitFor(`/Exported 2 notes and 0 relations to|Downloading/.test(document.querySelector('.toast')?.textContent ?? '')`, 'the message');
      const file = join(savedDir, files[0]);
      const saved = readFileSync(file, 'utf8'); // the .zip is not compressed
      for (const part of [`${target}.md`, 'target body', `${source}.md`, `[[${target}]] 2\\*3\\*4 typed just before`]) {
        expect(saved.includes(part), `the export has no ${JSON.stringify(part)}`);
      }
      rmSync(file);
      await deleteNotes(page, [source, target]);
      await emptyTrash(page, [source, target]);
    },
  },
  {
    id: 'F41',
    name: 'Import… adds a folder of Markdown files: it asks first, links work, opening a note keeps its place in the list, Undo takes it all back',
    platforms: BOTH,
    needs: ['F01'], // here for its empty graph, like F39
    async run(target) {
      const { page, savedDir } = target;
      const vault = join(savedDir, '..', 'E2E Vault');
      const empty = join(savedDir, '..', 'E2E No notes');
      const write = (path: string, content: string | Uint8Array, day: number) => {
        mkdirSync(join(vault, path, '..'), { recursive: true });
        writeFileSync(join(vault, path), content);
        utimesSync(join(vault, path), new Date(2026, 0, day), new Date(2026, 0, day));
      };
      write('E2E Home.md', '# Welcome\n\nSee [[e2e beta#Part|the part]], [[E2E Missing]] and ![[pic.png]].\n', 3);
      write('sub/E2E Beta.md', '---\ntags: [x]\n---\n\n## Part\n\n- one\n- [x] two\n', 2);
      write('sub/E2E Garbled.md', new Uint8Array([0x63, 0x61, 0x66, 0xe9]), 1); // "café" in Latin-1
      write('pic.png', 'x', 1);
      write('.obsidian/hidden.md', 'x', 1);
      mkdirSync(empty, { recursive: true });
      writeFileSync(join(empty, 'a.txt'), 'x');
      const names = ['E2E Home', 'E2E Beta', 'E2E Missing'];
      try {
        await page.waitFor(`[...document.querySelectorAll('.footer-button')].some((b) => b.textContent === 'Import…' && !b.disabled)`, 'the open store');
        const footer = await page.evaluate<number[]>(`[...document.querySelectorAll('.footer-button')].map((b) => Math.round(b.getBoundingClientRect().right))`);
        const pane = await page.evaluate<number>(`Math.round(document.querySelector('.list-pane').getBoundingClientRect().right)`);
        const expectedButtons = target.platform === 'desktop' ? 5 : 4;
        expect(footer.length === expectedButtons && footer.every((right) => right <= pane), `the footer buttons end at ${footer.join(', ')}, the pane at ${pane}`);
        if (target.folderPick) {
          await chooseFolder(target, null);
          await sleep(SAVE_MS);
          const shown = await page.evaluate<boolean>(`!!document.querySelector('.import-question, .toast-error')`);
          expect(!shown, 'cancelling the folder dialog showed a question or a notice');
        }
        await chooseFolder(target, empty);
        await expectNotice(page, 'There are no Markdown files (.md) in “E2E No notes”');

        const question = `document.querySelector('.import-question p')?.textContent`;
        for (const answer of ['Cancel', 'Import']) {
          await chooseFolder(target, vault);
          await page.waitFor(`${question} === 'Import 3 Markdown files from “E2E Vault”? Images and other files (1) are not imported.'`, 'the question');
          expect((await page.evaluate<number>(LIST_COUNT)) === 0, 'something was imported before the answer');
          await page.click('.import-question button', answer);
          await page.waitFor(`!${question}`, 'the question gone');
        }
        await page.waitFor(`document.querySelector('.toast:not(.toast-error)')?.textContent.includes('Imported 2 notes. Links to notes that don’t exist made 1 empty one.')`, 'the message');
        await expectNotice(page, 'sub/E2E Garbled.md');
        // Its subfolder is a folder, closed, with the note in it (T1.16).
        await page.waitFor(`${FOLDER_ROW('sub')}?.querySelector('.entity-time')?.textContent === '1'`, 'the folder “sub”, holding one note');
        await page.waitFor(listLacks('E2E Beta'), 'E2E Beta inside the closed folder');
        await page.clickAt(await folderCenter(page, 'sub'));
        for (const name of names) await page.waitFor(listHas(name), `"${name}" in the list`);
        const rows = await page.evaluate<number>(LIST_COUNT);
        expect(rows === names.length, `${rows} rows for ${names.length} notes: the list shows their links`);

        // Looking at a note is no edit: it keeps its date, and its place below the newer one.
        const order = async () => (await page.evaluate<string[]>(listNames)).filter((name) => names.includes(name)).join();
        const before = await order();
        expect(before.indexOf('E2E Beta') < before.indexOf('E2E Home'), `the notes are listed as ${before}: folders come first`);
        for (const name of ['E2E Beta', 'E2E Home']) {
          await selectNote(page, name);
          await sleep(SAVE_MS);
          expect((await order()) === before, `opening "${name}" changed the list from ${before} to ${await order()}`);
        }
        await page.waitFor(chipsAre(['the part', 'E2E Missing']), 'the chips');
        expect((await page.text(EDITOR)).includes('![[pic.png]]'), 'the image link is not kept as text');
        await page.click(`${EDITOR} .relation-chip`, 'the part', { modifiers: CTRL });
        await page.waitFor(`document.querySelector('${EDITOR} .block-revealed, ${EDITOR} h2')?.textContent === 'Part'`, 'the linked heading');
        expect((await page.text(EDITOR)).includes('tags: [x]'), 'the properties are lost');

        await clickUndo(page);
        await page.waitFor(`${LIST_COUNT} === 0 && !document.querySelector('.editor-pane .title-input') && !${FOLDER_ROW('sub')}`, 'an empty list, no folder, and no note open');
        await emptyTrash(page, names);
      } finally {
        for (const dir of [vault, empty]) rmSync(dir, { recursive: true, force: true });
      }
    },
  },
];
