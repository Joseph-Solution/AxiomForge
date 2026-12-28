// Shared types, constants, and DOM/list/editor/board/database helpers for e2e user flows.

import { rmSync, writeFileSync } from 'node:fs';
import { SHIFT, sleep, type Page } from '../cdp';
import { APP_READY } from '../start';
import type { Platform, Target } from '../targets';

export interface Flow {
  id: string;
  name: string;
  platforms: Platform[];
  /**
   * Earlier flows whose notes or state this one builds on (flows share one scratch database and
   * page). A subset run adds them (`selectFlows`), so `bun run e2e F18` can't fail on setup.
   */
  needs?: string[];
  /**
   * Runs on a launch of its own, after the shared one ends: for a check that ends the app, or that
   * starts it on a folder set up for it. `prepare` sets up that folder in an empty `root` and
   * returns the data folder to start on; without it, a fresh scratch folder.
   */
  ownLaunch?: { prepare?(root: string): string };
  run(target: Target): Promise<void>;
}

/** The flows to run for the requested ids, with everything they need, in list order. */
export function selectFlows(all: Flow[], only: string[]): Flow[] {
  if (only.length === 0) return all;
  const byId = new Map(all.map((f) => [f.id, f]));
  const wanted = new Set<string>();
  const add = (id: string) => {
    if (wanted.has(id)) return;
    const flow = byId.get(id);
    if (!flow) throw new Error(`no flow ${id}`);
    wanted.add(id);
    for (const need of flow.needs ?? []) add(need);
  };
  for (const id of only) add(id);
  return all.filter((f) => wanted.has(f.id));
}

export const BOTH: Platform[] = ['browser', 'desktop'];
export const DESKTOP: Platform[] = ['desktop'];

/** Save debounce (300 ms) plus a commit, with margin. */
export const SAVE_MS = 900;

export class Failure extends Error {}
export function expect(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Failure(message);
}

/**
 * Re-reads until `ok` holds, for a check that follows an action: the page may render the result a
 * frame or a slow load later (a CI runner is much slower than a dev machine). Throws `message` of the
 * last value read. A check that something did NOT happen can't be retried into passing: wait a fixed
 * time and use `expect` instead.
 */
export async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean, message: (value: T) => string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Failure(message(value));
    await sleep(100);
  }
}

export const EDITOR = '.editor-pane .ProseMirror';

export async function waitReady(page: Page): Promise<void> {
  await page.waitFor(APP_READY, 'the app', 20_000);
}

export async function reload(page: Page): Promise<void> {
  await page.send('Page.reload');
  await sleep(300);
  await waitReady(page);
  await sleep(300);
}

/**
 * The list draws only the rows in view (T1.9), so a row missing from the page says nothing: these
 * scroll through the list. `listNames` puts it back where it was. Both are promises of the page.
 */
export const SCROLL_LIST = `async (visit) => {
  const list = document.querySelector('.entity-list');
  if (!list) return null;
  const start = list.scrollTop;
  for (let top = 0; ; top += Math.max(100, list.clientHeight / 2)) {
    list.scrollTop = top;
    list.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const found = visit([...list.querySelectorAll('li[aria-posinset]')]);
    if (found) return found;
    if (top + list.clientHeight >= list.scrollHeight) break;
  }
  list.scrollTop = start;
  list.dispatchEvent(new Event('scroll'));
  return null;
}`;
export const listNames = `(async () => {
  const names = new Map();
  await (${SCROLL_LIST})((rows) => {
    for (const row of rows) names.set(Number(row.getAttribute('aria-posinset')), row.querySelector('.entity-name').textContent.trim());
  });
  return [...names].sort((a, b) => a[0] - b[0]).map(([, name]) => name);
})()`;
export const listHas = (title: string) => `${listNames}.then((names) => names.includes(${JSON.stringify(title)}))`;
export const listLacks = (title: string) => `${listNames}.then((names) => !names.includes(${JSON.stringify(title)}))`;
/** The first row has this name. Scrolls up for it: the next read sees the rows drawn there. */
export const firstInList = (title: string) => `(() => {
  const list = document.querySelector('.entity-list');
  if (list) list.scrollTop = 0;
  return list?.querySelector('li[aria-posinset="1"] .entity-name')?.textContent.trim() === ${JSON.stringify(title)};
})()`;
/** The list holds one row, with this name. */
export const listIsOnly = (title: string) => `${listNames}.then((names) => names.length === 1 && names[0] === ${JSON.stringify(title)})`;
/** How many rows the list holds, drawn or not. */
export const LIST_COUNT = `Number(document.querySelector('.entity-list li[aria-setsize]')?.getAttribute('aria-setsize') ?? 0)`;

export async function showEditor(page: Page): Promise<void> {
  if (await page.evaluate<boolean>(`!!document.querySelector('.canvas-pane')`)) {
    await page.click('.view-switch button', 'Editor');
    await page.waitFor(`!document.querySelector('.canvas-pane')`, 'the editor view');
  }
}

export async function showWhiteboard(page: Page): Promise<void> {
  await page.click('.view-switch button', 'Whiteboard');
  await page.waitFor(`!!document.querySelector('.canvas-viewport')`, 'the whiteboard');
  await sleep(300);
}

/** + Note, then a body (typed into the autofocused editor) and a title. */
export async function newNote(page: Page, title: string, body = ''): Promise<void> {
  await showEditor(page);
  const before = await page.evaluate<number>(LIST_COUNT);
  await page.click('button', '+ Note');
  await page.waitFor(
    `${LIST_COUNT} > ${before} && document.querySelector('.editor-pane .title-input')?.value === '' && !!document.querySelector(${JSON.stringify(EDITOR)})`,
    'the new note editor',
  );
  // Explicitly, rather than relying on autofocus: a headless window's focus is not the app's.
  await focusBodyEnd(page);
  if (body) await page.type(body);
  await page.click('.editor-pane .title-input');
  await page.type(title);
  await page.waitFor(listHas(title), `"${title}" in the list`);
}

/**
 * The list row named exactly `name`. Not "contains": a note can carry another's name, through a
 * link in its first line (T1.2), and would be picked first.
 */
export async function rowCenter(page: Page, name: string): Promise<{ x: number; y: number }> {
  return eventually(
    () =>
      page.evaluate<{ x: number; y: number } | null>(`(${SCROLL_LIST})((rows) => {
        const row = rows.find((r) => r.querySelector('.entity-name').textContent.trim() === ${JSON.stringify(name)})?.querySelector('.entity-row');
        if (!row) return null;
        row.scrollIntoView({ block: 'nearest' });
        const r = row.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })`),
    Boolean,
    () => `no list row named "${name}"`,
  ) as Promise<{ x: number; y: number }>;
}

/** A folder's row in the list, by its name (an expression). Folders come before the notes at the top level. */
export const FOLDER_ROW = (name: string) =>
  `[...document.querySelectorAll('.entity-list li.folder-row')].find((r) => (r.querySelector('.entity-name')?.textContent ?? r.querySelector('input')?.value) === ${JSON.stringify(name)})`;

/** The middle of a folder's row, scrolled into view. */
export async function folderCenter(page: Page, name: string): Promise<{ x: number; y: number }> {
  return eventually(
    () =>
      page.evaluate<{ x: number; y: number } | null>(`(() => {
        const row = ${FOLDER_ROW(name)}?.querySelector('.entity-row');
        if (!row) return null;
        row.scrollIntoView({ block: 'nearest' });
        const r = row.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`),
    Boolean,
    () => `no folder named "${name}"`,
  ) as Promise<{ x: number; y: number }>;
}

/** The × of a note's row (shown on hover). */
export async function deleteNote(page: Page, title: string): Promise<void> {
  await rowCenter(page, title); // scrolled into view
  await page.hover(`[aria-label="Delete ${title}"]`);
  await page.click(`[aria-label="Delete ${title}"]`);
}

export async function selectNote(page: Page, title: string): Promise<void> {
  await page.clickAt(await rowCenter(page, title));
  await page.waitFor(
    `document.querySelector('.editor-pane .title-input')?.value === ${JSON.stringify(title)} || !!document.querySelector('.canvas-pane')`,
    `"${title}" selected`,
  );
}

/** Focus the end of the center editor's body. */
export async function focusBodyEnd(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const pm = document.querySelector(${JSON.stringify(EDITOR)});
    pm.focus();
    const range = document.createRange();
    range.selectNodeContents(pm);
    range.collapse(false);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  })()`);
  await sleep(100);
}


/** Click at the right end of a line (a block), putting the cursor after its last character. */
export async function clickLineEnd(page: Page, selector: string): Promise<void> {
  const at = await page.evaluate<{ x: number; y: number }>(`(() => {
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: r.right - 4, y: r.top + r.height / 2 };
  })()`);
  await page.clickAt(at);
  await sleep(100);
}

/** The blockId of the center editor's text block whose text is exactly `text`. */
export async function blockIdOf(page: Page, text: string): Promise<string> {
  return page.evaluate<string>(`[...document.querySelectorAll('${EDITOR} [data-block-id]')].find((b) => b.matches('p, h1, h2, h3, li') && b.textContent === ${JSON.stringify(text)})?.dataset.blockId ?? ''`);
}

export function blockIdExists(blockId: string): string {
  return `!!document.querySelector('${EDITOR} [data-block-id="${blockId}"]')`;
}

/** Put the cursor at the start or end of the center editor's line whose text is `text`, or else starts with it. */
export async function placeCaret(page: Page, text: string, where: 'start' | 'end'): Promise<void> {
  await page.evaluate(`(() => {
    const pm = document.querySelector(${JSON.stringify(EDITOR)});
    const lines = [...pm.querySelectorAll('p')];
    const line = lines.find((p) => p.textContent === ${JSON.stringify(text)}) ?? lines.find((p) => p.textContent.startsWith(${JSON.stringify(text)}));
    pm.focus();
    const range = document.createRange();
    range.selectNodeContents(line);
    range.collapse(${where === 'start'});
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  })()`);
  await sleep(150);
}

/** Select from the end of one line to the end of a later one (so Backspace removes the later lines). */
export async function selectAcross(page: Page, fromText: string, toText: string): Promise<void> {
  await page.evaluate(`(() => {
    const pm = document.querySelector(${JSON.stringify(EDITOR)});
    const lines = [...pm.querySelectorAll('p')];
    const from = lines.find((p) => p.textContent === ${JSON.stringify(fromText)});
    const to = lines.find((p) => p.textContent === ${JSON.stringify(toText)});
    pm.focus();
    const range = document.createRange();
    range.selectNodeContents(from);
    range.collapse(false);
    const end = document.createRange();
    end.selectNodeContents(to);
    range.setEnd(end.endContainer, end.endOffset);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  })()`);
  await sleep(150);
}

export async function pickSuggestion(page: Page, label: string): Promise<void> {
  await page.waitFor(
    `[...document.querySelectorAll('.suggestion-item.active')].some((e) => e.textContent.includes(${JSON.stringify(label)}))`,
    `"${label}" highlighted in the menu`,
  );
  await page.press('Enter');
}

export const MENU = '.block-menu';
/** A right-click menu, open with the focus in it. */
export const MENU_OPEN = `!!document.activeElement?.closest('${MENU}')`;
export const MENU_CLOSED = `!document.querySelector('${MENU}')`;

/** What the open menus offer: at most one is ever open. */
export async function menuItems(page: Page): Promise<string[]> {
  expect((await page.count(MENU)) === 1, `${await page.count(MENU)} menus open`);
  return page.evaluate<string[]>(`[...document.querySelectorAll('${MENU} .block-menu-title')].map((e) => e.textContent)`);
}

export async function rightClickAt(page: Page, at: { x: number; y: number }): Promise<void> {
  await page.clickAt(at, { button: 'right' });
  await page.waitFor(MENU_OPEN, 'the menu of a right-click, focused');
}

export async function pickItem(page: Page, label: string): Promise<void> {
  await page.click(`${MENU} button`, label);
  await page.waitFor(MENU_CLOSED, `the menu closed by “${label}”`);
}

export async function clickUndo(page: Page): Promise<void> {
  await page.click('.toast button', 'Undo');
}

export const trashHas = (title: string) =>
  `[...document.querySelectorAll('.trash-name')].some((e) => e.textContent === ${JSON.stringify(title)})`;

export async function openTrash(page: Page): Promise<void> {
  await page.click('.footer-button', 'Trash');
  await page.waitFor(`!!document.querySelector('.trash-list li')`, 'the Trash');
}

export async function closeTrash(page: Page): Promise<void> {
  await page.click('.trash button', '← All notes');
  await page.waitFor(`!!document.querySelector('.entity-list')`, 'the list');
}

/** Delete these, each once the row before it is gone: the rows below move up under the pointer. */
export async function deleteNotes(page: Page, titles: string[]): Promise<void> {
  for (const title of titles) {
    await deleteNote(page, title);
    await page.waitFor(listLacks(title), `"${title}" gone from the list`);
  }
}

/** Empty Trash deletes what it shows, so first wait until it shows these. */
export async function emptyTrash(page: Page, titles: string[]): Promise<void> {
  await openTrash(page);
  for (const title of titles) await page.waitFor(trashHas(title), `"${title}" in the Trash`);
  await page.click('.trash button', 'Empty Trash');
  await page.click('.trash-empty .danger');
  await page.waitFor(`!!document.querySelector('.trash-none')`, 'an empty Trash');
  await closeTrash(page);
}

/** Click a button that asks for a file or a folder, and pick this one, through the page's own file chooser. */
export async function chooseFile(page: Page, button: string, file: string): Promise<void> {
  await page.send('Page.setInterceptFileChooserDialog', { enabled: true });
  const chooser = page.once('Page.fileChooserOpened');
  await page.click('button', button);
  await page.send('DOM.setFileInputFiles', { files: [file], backendNodeId: (await chooser).backendNodeId });
  await page.send('Page.setInterceptFileChooserDialog', { enabled: false });
}

export const restoreBackup = (page: Page, file: string) => chooseFile(page, 'Restore a backup…', file);

/**
 * Click Import… and pick this folder, or cancel (null). In a browser that is the page's own file chooser; the desktop
 * app asks with the OS's folder dialog, which `folderPick` answers (AXIOMFORGE_PICK_FOLDER, files.rs). The desktop
 * app must never open the page's file chooser for it: WebView2 would first ask "Upload N files to this site?".
 */
export async function chooseFolder({ page, folderPick }: Target, folder: string | null): Promise<void> {
  if (!folderPick) {
    if (folder === null) throw new Error('a browser has no way to cancel its file chooser through DevTools (R18 checks it by hand)');
    return chooseFile(page, 'Import…', folder);
  }
  if (folder === null) rmSync(folderPick, { force: true });
  else writeFileSync(folderPick, folder);
  await page.send('Page.setInterceptFileChooserDialog', { enabled: true });
  const chooser = page.once('Page.fileChooserOpened', 1000).then(() => true, () => false);
  await page.click('button', 'Import…');
  const opened = await chooser;
  await page.send('Page.setInterceptFileChooserDialog', { enabled: false });
  expect(!opened, 'Import… opened the page’s file chooser, not the folder dialog');
}

/** Paste into the center editor, as the clipboard sends it. */
export async function paste(page: Page, data: Record<string, string>): Promise<void> {
  await page.evaluate(`(() => {
    const data = new DataTransfer();
    for (const [type, text] of Object.entries(${JSON.stringify(data)})) data.setData(type, text);
    document.querySelector(${JSON.stringify(EDITOR)}).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  })()`);
}

export async function expectNotice(page: Page, text: string): Promise<void> {
  await page.waitFor(`document.querySelector('.toast-error')?.textContent.includes(${JSON.stringify(text)})`, `the notice "${text}"`);
  await page.click('.toast-error button', 'Dismiss');
}

/** A card on the whiteboard: its box in the viewport, or null. */
export async function card(page: Page, title: string): Promise<{ x: number; y: number; w: number; h: number } | null> {
  return page.evaluate(`(() => {
    const el = [...document.querySelectorAll('.board-node')].find((n) => n.textContent.includes(${JSON.stringify(title)}));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`);
}

/**
 * Where to take hold of a card: the middle of its title line. Earlier flows move cards, pan and
 * zoom, and on a small window (a CI runner) a card can be drawn, near the view, with that point
 * under another pane: a press there would never reach it. So pan it into view first if need be, and
 * make sure the point is the card's. Returns the card's place on the page too, as it is then.
 */
export async function holdOf(page: Page, title: string): Promise<{ grip: { x: number; y: number }; card: { x: number; y: number; w: number; h: number } }> {
  const read = () =>
    page.evaluate<{ card: { x: number; y: number; w: number; h: number }; board: { x: number; y: number; w: number; h: number }; hit: boolean } | null>(`(() => {
      const el = [...document.querySelectorAll('.board-node')].find((n) => n.textContent.includes(${JSON.stringify(title)}));
      const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
      if (!el) return null;
      const card = box(el);
      const hit = document.elementFromPoint(card.x + card.w / 2, card.y + 12);
      return { card, board: box(document.querySelector('.canvas-viewport')), hit: !!hit && el.contains(hit) && !hit.closest('button') };
    })()`);
  const gripOf = (c: { x: number; y: number; w: number }) => ({ x: c.x + c.w / 2, y: c.y + 12 });
  await eventually(read, Boolean, () => `"${title}" isn't drawn on the board`);
  // A few tries: how far a wheel step pans depends on the display's scale.
  for (let tries = 0; tries < 5; tries++) {
    const now = (await read())!;
    const { card: c, board: b } = now;
    if (now.hit && c.x >= b.x && c.x + c.w <= b.x + b.w && c.y >= b.y && c.y + c.h <= b.y + b.h) break;
    const middle = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    await page.wheel(middle, Math.round(c.x + c.w / 2 - middle.x), SHIFT); // sideways
    await page.wheel(middle, Math.round(c.y + c.h / 2 - middle.y));
    await sleep(200);
  }
  const now = (await eventually(read, (n) => !!n?.hit, (n) => `a press on "${title}" would land on something else: ${JSON.stringify(n)}`))!;
  return { grip: gripOf(now.card), card: now.card };
}

/**
 * Keeps the database from answering this page for `ms`, as a busy one does, and returns once it has
 * begun. In a browser another tab holds every table; on the desktop the page's requests wait.
 * A reload meanwhile drops whatever the page has asked for.
 */
export async function busyDatabase(page: Page, other: Page | null, ms: number): Promise<void> {
  if (!other) {
    await page.evaluate(`(() => {
      const fetch = window.fetch.bind(window);
      const until = performance.now() + ${ms};
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        const wait = url.endsWith('/store_call') ? until - performance.now() : 0;
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        return fetch(input, init);
      };
    })()`);
    return;
  }
  await other.evaluate(`(async () => {
    const open = indexedDB.open('axiomforge');
    const db = await new Promise((resolve, reject) => { open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
    const tx = db.transaction([...db.objectStoreNames], 'readwrite');
    const until = performance.now() + ${ms};
    await new Promise((resolve) => {
      const hold = () => { const r = tx.objectStore('entities').count(); r.onsuccess = () => { resolve(); if (performance.now() < until) hold(); }; };
      hold();
    });
    tx.oncomplete = () => db.close();
  })()`);
}

export const WRITE_FAILED = 'E2E: the database refused the write';

/** Every write of this tab fails (IndexedDB), until allowWrites or a reload. Dexie keeps the database's own methods, not its tables'. */
export async function failWrites(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const { put, add } = IDBObjectStore.prototype;
    const fail = () => { throw new Error(${JSON.stringify(WRITE_FAILED)}); };
    Object.assign(IDBObjectStore.prototype, { put: fail, add: fail });
    window.e2eAllowWrites = () => void Object.assign(IDBObjectStore.prototype, { put, add });
  })()`);
}

export async function allowWrites(page: Page): Promise<void> {
  await page.evaluate('window.e2eAllowWrites()');
}

/**
 * Holds back the writes asked from now on, as a busy database does (in a browser, the reads too), until the
 * returned function lets them go. With `refuse`, the first of them then fails with WRITE_FAILED (on the
 * desktop, each of them); what is asked after that is written again.
 */
export async function holdWrites(page: Page, platform: Platform): Promise<(refuse?: boolean) => Promise<void>> {
  if (platform === 'desktop') {
    // The store's request as the window sends it: JSON inside JSON.
    const commit = JSON.stringify('"op":"commit"').slice(1, -1);
    const unknown = JSON.stringify(`"op":"${WRITE_FAILED}"`).slice(1, -1);
    await page.evaluate(`(() => {
      const real = window.fetch.bind(window);
      let letGo, refused = false, holding = true;
      window.e2eWriteHeld = false;
      const held = new Promise((resolve) => (letGo = resolve));
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if (!holding || !url.endsWith('/store_call') || !init.body.includes(${JSON.stringify(commit)})) return real(input, init);
        window.e2eWriteHeld = true;
        await held;
        return real(input, refused ? { ...init, body: init.body.replace(${JSON.stringify(commit)}, ${JSON.stringify(unknown)}) } : init);
      };
      window.e2eLetGo = (refuse) => { refused = refuse; holding = false; window.fetch = real; letGo(); };
    })()`);
  } else {
    await page.evaluate(`(async () => {
      const open = indexedDB.open('axiomforge');
      const db = await new Promise((resolve, reject) => { open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
      const tx = db.transaction([...db.objectStoreNames], 'readwrite');
      let held = true;
      window.e2eLetGo = (refuse) => {
        held = false;
        if (!refuse) return;
        const { put, add } = IDBObjectStore.prototype;
        const once = () => { Object.assign(IDBObjectStore.prototype, { put, add }); throw new Error(${JSON.stringify(WRITE_FAILED)}); };
        Object.assign(IDBObjectStore.prototype, { put: once, add: once });
      };
      await new Promise((resolve) => {
        const hold = () => { const r = tx.objectStore('entities').count(); r.onsuccess = () => { resolve(); if (held) hold(); }; };
        hold();
      });
      tx.oncomplete = () => db.close();
    })()`);
  }
  return async (refuse = false) => {
    // On the desktop a write reaches the request only after its reads: let go sooner, it was never held.
    if (platform === 'desktop') await page.waitFor('window.e2eWriteHeld', 'a write held back');
    await page.evaluate(`window.e2eLetGo(${refuse})`);
  };
}

/**
 * Holds back the next read of one entity, as a slow disk does, until the returned function lets it go; with
 * `fail`, the read then fails. Ask for it with nothing else left to read, and wait for `window.e2eReadHeld`
 * before doing what is to overtake it.
 */
export async function holdRead(page: Page, platform: Platform): Promise<(fail?: boolean) => Promise<void>> {
  if (platform === 'desktop') {
    await page.evaluate(`(() => {
      const send = window.fetch;
      let go;
      const gate = new Promise((resolve) => (go = resolve));
      window.e2eReadHeld = false;
      window.e2eReadGo = go;
      window.fetch = async (url, init) => {
        const request = String(url).endsWith('/store_call') ? JSON.parse(JSON.parse(init.body).request) : null;
        if (request?.op !== 'getEntities' || request.ids.length !== 1) return send(url, init);
        window.fetch = send;
        window.e2eReadHeld = true;
        // An operation the store doesn't know: the read is refused.
        return send(url, (await gate) ? { ...init, body: init.body.replace('getEntities', 'refused') } : init);
      };
    })()`);
  } else {
    // Every read is one transaction over all the tables, done by now: only the app's news of it is held.
    await page.evaluate(`(() => {
      const { get } = IDBObjectStore.prototype;
      window.e2eReadHeld = false;
      IDBObjectStore.prototype.get = function (...args) {
        if (this.name === 'entities') {
          IDBObjectStore.prototype.get = get;
          const tx = this.transaction;
          const done = tx.oncomplete;
          tx.oncomplete = (event) => {
            window.e2eReadGo = (fail) => (fail ? tx.onabort(new Event('abort')) : done.call(tx, event));
            window.e2eReadHeld = true;
          };
        }
        return get.apply(this, args);
      };
    })()`);
  }
  return async (fail = false) => void (await page.evaluate(`window.e2eReadGo(${fail})`));
}

export const RENDER_FAILED = 'E2E: the list could not be drawn';

/** A bug in the app, as React sees one: the list throws the next time it is drawn (visibleRows' numbers), which takes the whole app down to the error screen. */
export async function crashApp(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const { map } = Array.prototype;
    Array.prototype.map = function (...args) {
      if (typeof this[0] === 'number') throw new Error(${JSON.stringify(RENDER_FAILED)});
      return map.apply(this, args);
    };
    window.e2eAllowDrawing = () => void (Array.prototype.map = map);
  })()`);
  await page.click('.list-pane [role="tab"]', 'Notes');
  await page.waitFor(`!!document.querySelector('[role="alert"]')?.textContent.includes(${JSON.stringify(RENDER_FAILED)})`, 'the error screen');
  await page.evaluate('window.e2eAllowDrawing()');
}

/**
 * Scrolls the board to a bare part of it, away from what other flows left there: a card of theirs, or a hub that
 * follows its members, could lie over the place a flow presses. Returns the way back.
 */
export async function toBareBoard(page: Page): Promise<() => Promise<void>> {
  const middle = await page.center('.canvas-viewport');
  const scroll = async (deltaY: number) => {
    for (let i = 0; i < 3; i++) await page.wheel(middle, deltaY);
    await sleep(300);
  };
  await scroll(1000);
  return () => scroll(-1000);
}

export async function dropOnBoard(page: Page, title: string, offset = { x: 0, y: 0 }): Promise<void> {
  const from = await rowCenter(page, title);
  // The offset from the board's center, kept 80 px inside it: on a small window (a CI runner) the
  // board is narrow, and a fixed offset landed in the list pane, which refuses the drop.
  const to = await page.evaluate<{ x: number; y: number }>(`(() => {
    const r = document.querySelector('.canvas-viewport').getBoundingClientRect();
    const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
    return {
      x: clamp(r.left + r.width / 2 + ${offset.x}, r.left + 80, r.right - 80),
      y: clamp(r.top + r.height / 2 + ${offset.y}, r.top + 80, r.bottom - 80),
    };
  })()`);
  await page.html5Drag(from, to);
  await page.waitFor(`(${await cardExpr(title)})`, `"${title}" on the board`);
}

/** The center editor's chips read exactly these labels, in order. */
export const chipsAre = (labels: string[]) =>
  `JSON.stringify([...document.querySelectorAll('${EDITOR} .relation-chip')].map((c) => c.textContent)) === ${JSON.stringify(JSON.stringify(labels))}`;

export const cardExpr = async (title: string) =>
  `[...document.querySelectorAll('.board-node')].some((n) => n.textContent.includes(${JSON.stringify(title)}))`;

/**
 * Writes rows straight into the app's database, past the app (it must be reloaded after), or deletes
 * them: what no one would make by hand, such as a thousand linked notes.
 */
export async function writeRows(
  page: Page,
  rows: { entities: Array<{ id: string }>; roles: Array<{ id: string }>; placements?: Array<{ viewId: string; entityId: string }> },
  remove = false,
): Promise<void> {
  await page.evaluate(`(async () => {
    const { entities, roles, placements = [] } = ${JSON.stringify(rows)};
    if (window.__TAURI_INTERNALS__) {
      const commit = async (writes) => {
        const reply = JSON.parse(await window.__TAURI_INTERNALS__.invoke('store_call', { request: JSON.stringify({ op: 'commit', expectedVersion: null, writes }) }));
        if (!reply.ok) throw new Error(JSON.stringify(reply));
      };
      await commit(${remove} ? { deletedEntities: entities.map((e) => e.id) } : { entities, roles, placements });
      return;
    }
    const open = indexedDB.open('axiomforge');
    const db = await new Promise((resolve, reject) => { open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
    const tx = db.transaction(['entities', 'summaries', 'roles', 'placements'], 'readwrite');
    for (const row of entities) {
      if (${remove}) { tx.objectStore('entities').delete(row.id); tx.objectStore('summaries').delete(row.id); continue; }
      tx.objectStore('entities').put(row);
      const { id, kind, title, createdAt, updatedAt, pinnedAt = null, plainText } = row;
      tx.objectStore('summaries').put({ id, kind, title, firstLine: plainText.split('\\n')[0], createdAt, updatedAt, pinnedAt, folderId: row.folderId ?? null, deleted: row.deletedAt != null, inline: row.linkOrigin === 'inline' });
    }
    for (const role of roles) ${remove} ? tx.objectStore('roles').delete(role.id) : tx.objectStore('roles').put(role);
    for (const p of placements) ${remove} ? tx.objectStore('placements').delete([p.viewId, p.entityId]) : tx.objectStore('placements').put(p);
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
    db.close();
  })()`);
}

/** `count` untitled notes named "E2E Chain <i>", each linking to the next on a line below its name. */
export function chainRows(count: number) {
  const id = (i: number) => `e2e-chain-${String(i).padStart(5, '0')}`;
  const entity = (extra: object) => ({
    title: null, parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 1, updatedAt: 1, deletedAt: null,
    deleteCause: null, hostId: null, plainText: '', linkTargets: [], ...extra,
  });
  const line = (i: number, at: string, content: object[]) => ({ type: 'paragraph', attrs: { blockId: `e2e-${i}-${at}` }, content });
  const entities: Array<{ id: string }> = [];
  const roles: Array<{ id: string }> = [];
  for (let i = 0; i < count; i++) {
    const [linked, relationId] = [i + 1 < count, `e2e-chain-link-${i}`];
    const chip = { type: 'relationLink', attrs: { relationId, targetId: id(i + 1), targetBlockId: null, alias: null } };
    entities.push({
      id: id(i),
      ...entity({
        kind: 'note',
        content: JSON.stringify({ type: 'doc', content: [line(i, 'name', [{ type: 'text', text: `E2E Chain ${i}` }]), ...(linked ? [line(i, 'link', [chip])] : []), line(i, 'text', [{ type: 'text', text: 'ordinary' }])] }),
        plainText: [`E2E Chain ${i}`, ...(linked ? [`E2E Chain ${i + 1}`] : []), 'ordinary'].join('\n'),
        linkTargets: linked ? [id(i + 1)] : [],
      }),
    });
    if (!linked) continue;
    entities.push({ id: relationId, ...entity({ kind: 'relation', linkOrigin: 'inline', hostId: id(i) }) });
    for (const [slot, target] of [i, i + 1].entries()) {
      roles.push({ id: `${relationId}-${slot}`, ...{ relationId, targetId: id(target), targetBlockId: null, roleName: slot ? 'target' : 'source', sortOrder: slot } });
    }
  }
  return { entities, roles };
}
