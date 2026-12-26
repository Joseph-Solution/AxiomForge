// The browser's one open tab (F85–F87). Every other tab here is opened `guarded`, as a user's would be.
// The first tab can't be closed (the run goes on in it), so it leaves the app while others take over.

import { sleep, type Page } from '../cdp';
import { APP_READY } from '../start';
import type { Target } from '../targets';
import {
  EDITOR,
  SAVE_MS,
  busyDatabase,
  crashApp,
  expect,
  focusBodyEnd,
  listNames,
  newNote,
  selectNote,
  waitReady,
  type Flow,
} from './helpers';

const BLOCKED = `!!document.body?.textContent.includes('AxiomForge is already open')`;
/** Lists what a tab opens or touches in the database and localStorage, from its first script on. */
const SPY = `window.e2eTouched = [];
  for (const [from, name] of [[IDBFactory, 'open'], [Storage, 'getItem'], [Storage, 'setItem'], [Storage, 'removeItem']]) {
    const real = from.prototype[name];
    from.prototype[name] = function (...args) { window.e2eTouched.push(name + ' ' + args[0]); return real.apply(this, args); };
  }`;

type Tab = { page: Page; close(): Promise<void> };

/** Runs `run` with a way to open tabs as a user does, and closes whatever it leaves open. */
async function withTabs(target: Target, run: (open: () => Promise<Tab>) => Promise<void>): Promise<void> {
  const url = await target.page.evaluate<string>('location.href');
  const tabs: Tab[] = [];
  try {
    await run(async () => {
      const tab = await target.openSecondTab!({ guarded: true, before: SPY });
      tabs.push(tab);
      return tab;
    });
  } finally {
    for (const tab of tabs) await tab.close();
    await target.page.send('Page.navigate', { url });
    await waitReady(target.page);
  }
}

/** Away from the app. The mark tells the page left from the one that Back ends on. */
async function leave(page: Page): Promise<void> {
  await page.evaluate('window.e2eLeft = true');
  await page.send('Page.navigate', { url: 'about:blank' });
}

/** The next document of the tab. Ask before the command that brings it: a command sent while it comes in is refused. */
const newPage = (page: Page) => page.once('Page.frameNavigated', 20_000);

/** Closes a tab the way its × does: the page hears that it is going. */
async function closeAsUser(tab: Tab): Promise<void> {
  await tab.page.send('Page.close').catch(() => {});
  await tab.close();
}

const blocked = (tab: Tab) => tab.page.waitFor(BLOCKED, 'the "already open" screen');

const bodyIs = (page: Page, text: string) =>
  page.waitFor(`document.querySelector('${EDITOR}')?.textContent === ${JSON.stringify(text)}`, `the note reading "${text}"`);

export const oneTabFlows: Flow[] = [
  {
    id: 'F85',
    name: 'a second tab says AxiomForge is already open and reads and writes nothing; when the first closes, one waiting tab opens by itself',
    platforms: ['browser'],
    async run(target) {
      await withTabs(target, async (open) => {
        await leave(target.page);
        const first = await open();
        await waitReady(first.page);
        const second = await open();
        await blocked(second);
        const third = await open();
        await blocked(third);
        await sleep(1500);
        const touched = await second.page.evaluate<string[]>('window.e2eTouched');
        expect(touched.length === 0, `the waiting tab touched the data: ${touched.join(', ')}`);
        expect(!(await second.page.evaluate<boolean>(`!!document.querySelector('button')`)), 'the screen has no button');

        await closeAsUser(first);
        await waitReady(second.page);
        await sleep(1500);
        expect(await third.page.evaluate<boolean>(BLOCKED), 'the third tab opened too');
        await closeAsUser(second);
        await waitReady(third.page);
      });
    },
  },
  {
    id: 'F86',
    name: 'text typed in the last moment before the first tab closes, also while a save is being written, is in the tab that takes over',
    platforms: ['browser'],
    async run(target) {
      const T = 'E2E One tab';
      let text = 'start';
      await withTabs(target, async (open) => {
        await leave(target.page);
        let holder = await open();
        await waitReady(holder.page);
        await newNote(holder.page, T, text);
        await sleep(SAVE_MS);
        // The database busy, so the save is still being written; before the save starts; about when it does.
        for (const [round, pause, busy] of [[1, 500, true], [2, 0, false], [3, 150, false], [4, 305, false]] as const) {
          const next = await open();
          await blocked(next);
          await focusBodyEnd(holder.page);
          // The waiting tab holds the database here only to make the write slow.
          if (busy) await busyDatabase(holder.page, next.page, 1500);
          await holder.page.type(` a${round}`);
          await sleep(pause);
          await holder.page.type(` b${round}`);
          await closeAsUser(holder);
          text += ` a${round} b${round}`;
          await waitReady(next.page);
          await selectNote(next.page, T);
          await bodyIs(next.page, text);
          holder = next;
        }
        await sleep(SAVE_MS);
        const copies = (await holder.page.evaluate<string[]>(listNames)).filter((name) => name.startsWith(`${T} (`));
        expect(copies.length === 0, `a conflict copy: ${copies.join(', ')}`);
      });
      await selectNote(target.page, T);
      await bodyIs(target.page, text);
    },
  },
  {
    id: 'F87',
    name: 'reloading the only tab never shows the screen; Back, a crash and the error screen leave exactly one tab open',
    platforms: ['browser'],
    async run(target) {
      const { page } = target;
      await page.evaluate('sessionStorage.removeItem("e2eBlocked")');
      const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `new MutationObserver(() => { if (${BLOCKED}) sessionStorage.e2eBlocked = '1'; }).observe(document, { childList: true, subtree: true });`,
      });
      try {
        for (let i = 0; i < 5; i++) {
          const first = newPage(page);
          if (i === 0) {
            // At once: both before either has brought its page.
            await Promise.all([page.send('Page.reload'), page.send('Page.reload'), first]);
          } else {
            await page.send('Page.reload');
            await first;
            // A second reload before, and after, the first has started the app.
            if (i === 4) await waitReady(page);
            else await sleep((i - 1) * 40);
            const second = newPage(page);
            await page.send('Page.reload');
            await second;
          }
          await waitReady(page);
        }
        expect(!(await page.evaluate<string | null>('sessionStorage.getItem("e2eBlocked")')), 'a reload showed the screen');
      } finally {
        await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      }

      await withTabs(target, async (open) => {
        const backToApp = async () => {
          await page.evaluate('history.back()');
          // A page back from the Back cache reloads itself: the one to go on with is the one without the mark.
          await page.waitFor(`!window.e2eLeft && (${APP_READY} || ${BLOCKED})`, 'a new page after Back', 20_000);
        };
        // Away and Back with nobody waiting: the page that returns holds the lock again.
        await leave(page);
        await sleep(500);
        await backToApp();
        await waitReady(page);
        const other = await open();
        await blocked(other);
        // Away with a tab waiting: it opens, and Back finds the app taken.
        await leave(page);
        await waitReady(other.page);
        await backToApp();
        await page.waitFor(BLOCKED, 'the screen, back on a page another tab replaced');
        await closeAsUser(other);
        await waitReady(page);

        await leave(page);
        const crashing = await open();
        await waitReady(crashing.page);
        const afterCrash = await open();
        await blocked(afterCrash);
        void crashing.page.send('Page.crash').catch(() => {});
        await waitReady(afterCrash.page); // no mark: after the limit

        // The error screen keeps the lock until its tab goes.
        const afterError = await open();
        await blocked(afterError);
        await newNote(afterCrash.page, 'E2E Error tab', 'before');
        await focusBodyEnd(afterCrash.page);
        await afterCrash.page.type(' and after');
        await crashApp(afterCrash.page);
        await sleep(SAVE_MS);
        expect(await afterError.page.evaluate<boolean>(BLOCKED), 'the error screen let the lock go');
        await closeAsUser(afterCrash);
        await waitReady(afterError.page);
        await selectNote(afterError.page, 'E2E Error tab');
        await bodyIs(afterError.page, 'before and after');
      });
    },
  },
];
