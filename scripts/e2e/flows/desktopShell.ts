// Desktop shell, window lifecycle, and SQLite durability flows (D01–D04, D08, D05–D07, D09, D10).

import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CTRL, sleep } from '../cdp';
import { APP_READY } from '../start';
import {
  BOTH,
  DESKTOP,
  EDITOR,
  Failure,
  RENDER_FAILED,
  SAVE_MS,
  WRITE_FAILED,
  busyDatabase,
  crashApp,
  expect,
  expectNotice,
  focusBodyEnd,
  newNote,
  rightClickAt,
  showWhiteboard,
  waitReady,
  type Flow,
} from './helpers';

export const desktopShellFlows: Flow[] = [
  {
    id: 'D01',
    name: 'navigation never leaves the app',
    platforms: DESKTOP,
    async run({ page }) {
      await page.evaluate(`location.href = 'about:blank'`);
      await sleep(800);
      expect(await page.evaluate(APP_READY), 'the window navigated away to about:blank');
      await page.evaluate(`location.href = 'file:///C:/Windows/win.ini'`);
      await sleep(800);
      expect(await page.evaluate(APP_READY), 'the window navigated to a file');
    },
  },
  {
    id: 'D02',
    name: 'window.open makes no popup window',
    platforms: DESKTOP,
    async run(target) {
      const before = await target.pageCount();
      const blocked = await target.page.evaluate(`window.open('axiomforge-e2e://popup') === null`);
      await sleep(800);
      expect(blocked === true && (await target.pageCount()) === before, 'a popup window appeared');
    },
  },
  {
    id: 'D03',
    name: 'a stray file drop is refused',
    platforms: BOTH,
    async run({ page }) {
      await newNote(page, 'E2E Drop target', 'unchanged body');
      // Over the list (the page-wide guard) and over the editor: the drop is refused and nothing is
      // inserted. The pointer itself ("no drop", not "copy") is only visible to a real OS drag: a page
      // can't set dropEffect on a DataTransfer it built, so that half is R11 (feature matrix).
      const results = await page.evaluate<Record<string, string>>(`(() => {
        const out = {};
        for (const [name, selector] of [['list', '.list-pane'], ['editor', ${JSON.stringify(EDITOR)}]]) {
          const data = new DataTransfer();
          data.items.add(new File(['x'], 'dropped.txt', { type: 'text/plain' }));
          const el = document.querySelector(selector);
          const r = el.getBoundingClientRect();
          const at = { clientX: r.left + 20, clientY: r.top + 10 };
          const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data, ...at });
          el.dispatchEvent(over);
          const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data, ...at });
          el.dispatchEvent(drop);
          out[name] = [over.defaultPrevented, drop.defaultPrevented].join(' ');
        }
        return out;
      })()`);
      for (const [where, got] of Object.entries(results)) {
        expect(got === 'true true', `a file over the ${where} was not refused (dragover, drop prevented: ${got})`);
      }
      await sleep(SAVE_MS);
      const body = await page.evaluate(`document.querySelector(${JSON.stringify(EDITOR)}).innerText.trim()`);
      expect(body === 'unchanged body', `the drop changed the note: ${JSON.stringify(body)}`);
    },
  },
  {
    id: 'D04',
    name: 'no page menu outside text; text fields keep theirs, without Writing direction, Print and Import passwords',
    platforms: DESKTOP,
    async run({ page, menuLog }) {
      // With some text of the page selected: its own menu shows over that text (Copy), and only there.
      const menus = await page.evaluate<{ pane: boolean; field: boolean; beside: boolean; selected: boolean }>(`(() => {
        const heading = document.querySelector('.brand');
        getSelection().selectAllChildren(heading);
        const r = document.createRange();
        r.selectNodeContents(heading);
        const box = r.getBoundingClientRect();
        const fire = (el, x = 0, y = 0) => { const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }); el.dispatchEvent(e); return e.defaultPrevented; };
        const out = {
          pane: fire(document.querySelector('.list-pane')),
          field: fire(document.querySelector('input.search')),
          beside: fire(heading, box.right + 20, box.top + 5),
          selected: fire(heading, box.left + 5, box.top + 5),
        };
        getSelection().removeAllRanges();
        return out;
      })()`);
      expect(menus.pane && !menus.field && menus.beside && !menus.selected, `the page menu refused: ${JSON.stringify(menus)}`);

      // What WebView2 would show, from a real right-click: read by the shell, as no test can read that menu.
      /** The menus since the last call, one a line. */
      const shown = () => {
        if (!existsSync(menuLog!)) return '';
        const lines = readFileSync(menuLog!, 'utf8').trim();
        rmSync(menuLog!);
        return lines;
      };
      const menuAt = async (selector: string) => {
        shown();
        await page.clickAt(await page.center(selector), { button: 'right' });
        await sleep(500);
        return shown();
      };
      await newNote(page, 'E2E Text menu', 'some words here');
      const native = { text: await menuAt(`${EDITOR} p`), title: await menuAt('.editor-pane .title-input'), search: await menuAt('input.search'), selected: '' };
      await focusBodyEnd(page);
      await page.press('a', CTRL);
      native.selected = await menuAt(`${EDITOR} p`);
      for (const [where, menu] of Object.entries(native)) {
        expect(/\bcut:.*\bpaste:/.test(menu) && !menu.includes('\n'), `the menu of the ${where}: ${menu || 'none'}`);
        expect(!/:4112[23]\b/.test(menu), `Writing direction in the menu of the ${where}: ${menu}`);
        expect(!/\bprint:/.test(menu), `Print in the menu of the ${where}: ${menu}`);
        expect(!/:52999\b/.test(menu), `Import passwords in the menu of the ${where}: ${menu}`);
        expect(!/^-|- -|-$/.test(menu), `a stray separator in the menu of the ${where}: ${menu}`);
      }
      // Where the app has no menu, none opens; where it has its own, not this one too.
      expect((await menuAt('.brand')) === '', 'the page menu over the app’s name');
      shown();
      await page.hover(`${EDITOR} p`, 'some words here');
      await page.waitFor(`!!document.querySelector('[aria-label="Drag to move block"]')`, 'the handle');
      await rightClickAt(page, await page.center('[aria-label="Drag to move block"]'));
      await sleep(300);
      expect(shown() === '', 'the text menu under the block menu');
      await page.press('Escape');
    },
  },
  {
    id: 'D08',
    name: 'a backup that cannot be written is explained, and leaves no half-written file',
    platforms: DESKTOP,
    async run({ page, savedDir }) {
      const taken = join(savedDir, 'backup.json');
      rmSync(taken, { force: true }); // left by F39 if it failed
      mkdirSync(taken); // a folder under the chosen name: the last step of the save fails
      await page.click('button', 'Back up…');
      await expectNotice(page, 'Could not save');
      expect(readdirSync(savedDir).join() === 'backup.json', `left behind: ${readdirSync(savedDir).join(', ')}`);
      rmSync(taken, { recursive: true });
    },
  },
  {
    id: 'D05',
    name: 'the saved data is in SQLite',
    platforms: DESKTOP,
    needs: ['F02', 'F21'],
    async run({ dataDir }) {
      const db = new Database(join(dataDir!, 'axiomforge.sqlite'), { readonly: true });
      try {
        const titles = (db.query("SELECT title FROM entities WHERE kind = 'note' AND deleted_at IS NULL").all() as Array<{ title: string }>).map((r) => r.title);
        expect(titles.includes('E2E Alpha') && titles.includes('E2E Refresh'), `notes in SQLite: ${titles.join(', ')}`);
      } finally {
        db.close();
      }
    },
  },
  {
    id: 'D06',
    name: 'a database that cannot open is explained in the window',
    platforms: DESKTOP,
    ownLaunch: {
      // A folder where the database file should be: SQLite can't open it, the window still can.
      prepare(root) {
        mkdirSync(join(root, 'axiomforge.sqlite'), { recursive: true });
        return root;
      },
    },
    async run({ page }) {
      await page.waitFor(`document.body.innerText.includes('Could not open the database')`, 'the error in the window', 15_000);
    },
  },
  {
    id: 'D07',
    name: 'closing the window leaves one self-contained database file',
    platforms: DESKTOP,
    ownLaunch: {},
    async run(target) {
      const { page, dataDir } = target;
      await waitReady(page);
      await newNote(page, 'E2E Clean exit', 'kept in the main file');
      await sleep(SAVE_MS);
      // The way the window's X button (or Alt+F4) closes it; every other flow's app is killed.
      const code = await target.closeWindow!();
      expect(code === 0, `the app exited with code ${code} after its window closed`);
      const wal = join(dataDir!, 'axiomforge.sqlite-wal');
      const walBytes = existsSync(wal) ? statSync(wal).size : 0;
      expect(walBytes === 0, `the window closed and left ${walBytes} bytes in axiomforge.sqlite-wal: the exit checkpoint didn't run`);
      // The main file alone holds the note: a copy of it without its -wal and -shm still has it.
      const copy = join(dataDir!, '..', 'copied-alone.sqlite');
      copyFileSync(join(dataDir!, 'axiomforge.sqlite'), copy);
      const db = new Database(copy);
      let titles: string[];
      try {
        titles = (db.query("SELECT title FROM entities WHERE kind = 'note'").all() as Array<{ title: string }>).map((r) => r.title);
      } catch (error) {
        throw new Failure(`the database file alone can't be read: ${String(error)}`);
      } finally {
        db.close();
      }
      expect(titles.includes('E2E Clean exit'), `the database file alone has notes: ${titles.join(', ') || 'none'}`);
    },
  },
  {
    id: 'D09',
    name: 'closing the window right after a zoom keeps the view and the zoom (T1.8)',
    platforms: DESKTOP,
    ownLaunch: {},
    async run(target) {
      const { page, dataDir } = target;
      await waitReady(page);
      await showWhiteboard(page);
      await sleep(SAVE_MS); // the switch to the board is stored by now
      const close = await target.armCloseWindow!();
      await page.click('[aria-label="Zoom out"]');
      // At once: a setting is written 0.3 s after it stops changing, so the zoom's is still pending
      // and only the window's close handler writes it.
      const code = await close();
      expect(code === 0, `the app exited with code ${code} after its window closed`);
      const db = new Database(join(dataDir!, 'axiomforge.sqlite'), { readonly: true });
      let settings: Record<string, unknown>;
      try {
        settings = Object.fromEntries(
          (db.query('SELECT key, value FROM ui_state').all() as Array<{ key: string; value: string }>).map((r) => [r.key, JSON.parse(r.value)]),
        );
      } finally {
        db.close();
      }
      const viewports = Object.entries(settings).filter(([key]) => key.startsWith('viewport:'));
      expect(settings.centerView === 'whiteboard', `the view kept at close: ${JSON.stringify(settings)}`);
      expect(
        viewports.length === 1 && Math.abs((viewports[0][1] as { k: number }).k - 1 / 1.2) < 1e-9,
        `the zoom kept at close: ${JSON.stringify(settings)}`,
      );
    },
  },
  {
    id: 'D10',
    name: 'closing the window from the error screen, with what was just typed still unsaved, keeps it',
    platforms: DESKTOP,
    ownLaunch: {},
    async run(target) {
      const { page, dataDir } = target;
      await waitReady(page);
      await newNote(page, 'E2E Crash close', 'before');
      await sleep(SAVE_MS);
      const close = await target.armCloseWindow!();
      await focusBodyEnd(page);
      await busyDatabase(page, null, 2500);
      await page.type(' and after');
      await crashApp(page);
      await sleep(300); // the error screen's close listener is registered with the shell
      const code = await close();
      expect(code === 0, `the app exited with code ${code} after its window closed`);
      const db = new Database(join(dataDir!, 'axiomforge.sqlite'), { readonly: true });
      try {
        const texts = (db.query('SELECT plain_text FROM entities').all() as Array<{ plain_text: string }>).map((r) => r.plain_text);
        expect(texts.includes('before and after'), `the notes in the database after the close: ${JSON.stringify(texts)}`);
      } finally {
        db.close();
      }
    },
  },
];

/** Problems a flow causes on purpose (navigation attempts, reloading mid-save, an unwritable file). */
export const EXPECTED_PROBLEMS = [
  /console.error: Could not save .*backup\.json/, // D08
  new RegExp(WRITE_FAILED), // F55
  new RegExp(RENDER_FAILED), // F75
  /console.error: Could not save this setting/, // F106
  /axiomforge-e2e:|win\.ini|Not allowed to load local resource|about:blank/,
  /IPC custom protocol failed|Couldn't find callback id/, // a reload cut off a Tauri IPC call (F21)
];
