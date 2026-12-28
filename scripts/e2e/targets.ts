// The two platforms the same flows run on, each started fresh on scratch data:
// - browser: a production build (IndexedDB) served by `vite preview`, in a headless Edge or Chrome
//   with its own profile;
// - desktop: the release app (src-tauri/target/release, SQLite) on a scratch AXIOMFORGE_DATA_DIR,
//   driven through WebView2's DevTools port.
// Neither touches the user's notes. See docs/guides/dev-process.md (Test layers).
//
// Runs from several folders can go on at once: no port and no scratch folder is shared. Whoever listens asks
// the system for a free port (port 0), so there is no gap between finding one and using it, and the runner
// learns a browser's port only from the profile it gave that browser.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { preview, type PreviewServer } from 'vite';
import { Page, sleep } from './cdp';
import { describeMachine, describePage, keepReport } from './describe';
import { APP_READY, START_LIMITS, StartError, awaitStart, formatTimes, type DevToolsTarget, type PageState } from './start';
import { parkWindow } from './window';

export type Platform = 'browser' | 'desktop';

export interface Target {
  platform: Platform;
  page: Page;
  /** The app's scratch data folder (desktop only). */
  dataDir?: string;
  /** Pages (windows) the target has open: a popup would add one. */
  pageCount(): Promise<number>;
  /**
   * URLs the app sent out of itself since the last call (a web link opened): new browser tabs, which
   * are closed, or the desktop shell's AXIOMFORGE_OPEN_LOG, so the user's browser never opens.
   */
  takeOpenedUrls(): Promise<string[]>;
  /**
   * Where a file the app saves lands: the browser's download folder, or the folder of the desktop
   * shell's AXIOMFORGE_SAVE_PATH, which replaces the save dialog (files.rs).
   */
  savedDir: string;
  /**
   * Desktop only: the file the shell's AXIOMFORGE_PICK_FOLDER names, which replaces the folder dialog (files.rs). The
   * folder written in it is picked; no file is the user cancelling.
   */
  folderPick?: string;
  /**
   * Desktop only: the file the shell's AXIOMFORGE_MENU_LOG names (text_menu.rs): the items of each menu WebView2
   * would have shown, one menu a line. None opens then.
   */
  menuLog?: string;
  /** What the app process printed lately (desktop: the shell's stderr and stdout), for a failure. */
  recentOutput(): string;
  /**
   * Desktop only: closes the app's window the way its X button does (WM_CLOSE), waits for the app
   * to exit, and returns its exit code. `stop()` kills the app instead.
   */
  closeWindow?(): Promise<number>;
  /**
   * Desktop only: closeWindow in two steps. Finding the window is slow (PowerShell); the returned
   * `close` then posts WM_CLOSE at once, so a flow can close the window within a few milliseconds
   * of an action, while something it started is still pending.
   */
  armCloseWindow?(): Promise<() => Promise<number>>;
  /**
   * Browser only: a second tab on the app, sharing the first one's database and localStorage (as a
   * user's second tab does). Close it with its `close()`. It opens past the one-tab limit, so two
   * writers stay testable; `guarded` opens it as a user's would be. `before` runs before the app.
   */
  openSecondTab?(options?: { guarded?: boolean; before?: string }): Promise<{ page: Page; close(): Promise<void> }>;
  stop(): Promise<void>;
}

const ROOT = resolve(import.meta.dir, '../..');
// CARGO_TARGET_DIR, as for the build: a release app you have open locks the default target's exe,
// so an absolute CARGO_TARGET_DIR (such as <repo>/src-tauri/target-e2e) builds and tests a copy
// beside it (docs/guides/getting-started.md).
export const DESKTOP_EXE = join(resolve(ROOT, process.env.CARGO_TARGET_DIR ?? 'src-tauri/target'), 'release/axiomforge.exe');
export const READER_EXE = join(resolve(ROOT, process.env.CARGO_TARGET_DIR ?? 'src-tauri/target'), 'release/axiomforge-reader.exe');
/** The release app's own page. Its window opens on `about:blank` first. */
const DESKTOP_APP_URL = 'http://tauri.localhost/';

const BROWSERS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

async function pageTargets(port: number): Promise<DevToolsTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json`);
  return (await response.json()) as DevToolsTarget[];
}

/**
 * A test page must never be treated as a background tab: throttled, it stops producing frames and
 * every input event waits ~5 s for its acknowledgement (seen as F18 hanging mid-run on Edge).
 */
const NO_THROTTLING = [
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
];

/**
 * The test browser reaches this machine only. Some 12 s after it starts, Chrome fetches models of its own
 * from Google, and saves them where the test has downloads go (`downloads.htm`), as if the app had saved
 * them. No switch turns that off; `--disable-background-networking` doesn't.
 */
const LOCAL_ONLY = '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1';

/** wry's own WebView2 arguments, which the shell's AXIOMFORGE_WEBVIEW_ARGS replaces (main.rs). */
const WRY_DISABLED_FEATURES = ['msWebOOUI', 'msPdfOOUI', 'msSmartScreenProtection'];

/**
 * The desktop app's WebView2 arguments: a DevTools port, no throttling, and wry's defaults. Chromium
 * keeps only the last of a repeated switch, so every disabled feature goes into one
 * `--disable-features`. Passed through the shell (AXIOMFORGE_WEBVIEW_ARGS): WebView2's own
 * WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS was ignored on the CI runner.
 */
export function desktopWebviewArgs(): string {
  const prefix = '--disable-features=';
  const features = [...WRY_DISABLED_FEATURES, ...NO_THROTTLING.filter((a) => a.startsWith(prefix)).flatMap((a) => a.slice(prefix.length).split(','))];
  const other = NO_THROTTLING.filter((a) => !a.startsWith(prefix));
  return ['--remote-debugging-port=0', ...other, `${prefix}${features.join(',')}`].join(' ');
}

/**
 * The DevTools port of the browser that was started on this profile: given port 0, it takes a free one and
 * writes it into the profile. A browser of another run has another profile, so it is never this one's.
 * Throws until the file is written.
 */
export function devToolsPort(profile: string): number {
  const written = /^(\d+)\r?\n/.exec(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8'));
  if (!written) throw new Error(`the browser has not written its DevTools port yet (${profile})`);
  return Number(written[1]);
}

/** Ports from 1024 up that Chrome refuses to load a page from (ERR_UNSAFE_PORT); the system can give one. */
export const UNSAFE_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

/** `vite preview` of the build in `root`/dist, inside this process, on a free port of this run's own. */
export async function serveBuild(root: string): Promise<{ url: string; close(): Promise<void> }> {
  const refused: PreviewServer[] = []; // held until a good one is found, so the system gives another
  try {
    for (;;) {
      const server = await preview({ root, logLevel: 'error', preview: { host: '127.0.0.1', port: 0, strictPort: true } });
      const { port } = server.httpServer.address() as AddressInfo;
      if (!UNSAFE_PORTS.has(port)) return { url: `http://127.0.0.1:${port}/`, close: () => server.close() };
      refused.push(server);
    }
  } finally {
    await Promise.all(refused.map((server) => server.close()));
  }
}

const PAGE_STATE = `({ url: location.href, readyState: document.readyState, ready: ${APP_READY} })`;

/**
 * Waits until the app's own page is there and drew its window (start.ts), and says how long each phase
 * took, so a slow start shows in the log of a run that passed too. A start that fails says what the page
 * showed and logged, what the app printed and what the machine was doing, and keeps that in e2e-artifacts/.
 */
/** The app was started, and never got ready: not a port in use, or a build that is missing. */
export class AppStartError extends Error {}

async function startPage(platform: Platform, port: () => number, isApp: (url: string) => boolean, process: { pid: number; exitCode: number | null }, printed: () => string): Promise<Page> {
  let whileSlow: Promise<string> | null = null;
  try {
    const { page, times } = await awaitStart<Page>({
      targets: async () => pageTargets(port()),
      isApp,
      connect: (target) => Page.connect(target.webSocketDebuggerUrl),
      look: (page) => page.evaluate<PageState>(PAGE_STATE),
      exited: () => process.exitCode,
      slow: () => void (whileSlow = describeMachine(process.pid).catch(String)),
      now: () => performance.now(),
      sleep,
    });
    console.log(`started: ${formatTimes(times)}`);
    if (whileSlow) console.log(`a slow start; after ${START_LIMITS.slowMs / 1000} s:\n${await (whileSlow as Promise<string>)}`);
    return page;
  } catch (error) {
    const { times, page } = error instanceof StartError ? (error as StartError<Page>) : { times: [], page: null };
    const lines = [`phases: ${formatTimes(times)}`];
    if (page) lines.push(...(await describePage(page, `${platform}-start`, { whole: true })));
    lines.push(`the app printed: ${printed() || 'nothing'}`);
    if (whileSlow) lines.push(`after ${START_LIMITS.slowMs / 1000} s:\n${await (whileSlow as Promise<string>)}`);
    if (process.exitCode === null) lines.push(`at the end:\n${await describeMachine(process.pid).catch(String)}`);
    page?.close();
    throw new AppStartError(`${error instanceof Error ? error.message : String(error)}\n${keepReport(`${platform}-start`, lines)}`);
  }
}

/** Keeps the last few KB a process prints, to explain a failed start. */
function tail(stream: ReadableStream<Uint8Array>): () => string {
  let text = '';
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) text = (text + decoder.decode(chunk, { stream: true })).slice(-4000);
  })().catch(() => {});
  return () => text.trim();
}

/**
 * E2E_CPU_SLOWDOWN=8 runs a page as if on a CPU 8x slower: timing bugs that only a slow CI runner
 * hits show up locally too.
 */
export async function slowDown(page: Page): Promise<void> {
  const rate = Number(process.env.E2E_CPU_SLOWDOWN ?? 1);
  if (rate > 1) await page.send('Emulation.setCPUThrottlingRate', { rate });
}

/** What each launch that isn't stopped yet holds. */
const held = new Set<() => Promise<void>>();
let interrupted = false;

/** For an interrupted run: undoes every launch, the ones still starting too, and refuses new ones. */
export async function releaseAll(): Promise<void> {
  interrupted = true;
  await Promise.all([...held].map((release) => release()));
}

/**
 * Runs a launch. `keep` takes how to undo each thing as soon as the launch has it. All of it is undone,
 * newest first and only once, when the start fails, by releaseAll, or else by the target's stop().
 */
async function holding(start: (keep: (undo: () => unknown) => void) => Promise<Omit<Target, 'stop'>>): Promise<Target> {
  if (interrupted) throw new Error('the run was interrupted');
  const undos: (() => unknown)[] = [];
  let released: Promise<void> | undefined;
  const undo = async (step: () => unknown) => {
    try {
      await step();
    } catch (error) {
      console.log(`note: could not clean up (${String(error)})`);
    }
  };
  const release = (): Promise<void> =>
    (released ??= (async () => {
      for (const step of undos.reverse()) await undo(step);
      held.delete(release);
    })());
  held.add(release);
  const keep = (step: () => unknown) => {
    if (!released) return void undos.push(step);
    void undo(step); // released while this was on its way
    throw new Error('the run was interrupted');
  };
  try {
    return { ...(await start(keep)), stop: release };
  } catch (error) {
    await release();
    throw error;
  }
}

export async function launchBrowser(): Promise<Target> {
  const browser = BROWSERS.find((path) => existsSync(path));
  if (!browser) throw new Error('No Edge or Chrome found for the browser target');
  // A production build served by `vite preview`: no dependency re-optimizing mid-run, and the same
  // bundle the desktop app ships (dist/).
  const viteBin = join(ROOT, 'node_modules/vite/bin/vite.js');
  const build = Bun.spawnSync([process.execPath, viteBin, 'build', '--logLevel', 'error'], { cwd: ROOT, stderr: 'pipe' });
  if (build.exitCode !== 0) throw new Error(`vite build failed: ${build.stderr.toString()}`);
  return holding(async (keep) => {
    const profile = mkdtempSync(join(tmpdir(), 'axiomforge-e2e-browser-'));
    keep(() => removeWhenFree(profile));
    const vite = await serveBuild(ROOT);
    keep(() => vite.close());
    const appUrl = vite.url;
    const chromium = Bun.spawn(
      [
        browser,
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--window-size=1400,900',
        '--no-first-run',
        '--no-default-browser-check',
        LOCAL_ONLY,
        ...NO_THROTTLING,
        appUrl,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    keep(async () => {
      chromium.kill();
      await chromium.exited;
    });
    const page = await startPage('browser', () => devToolsPort(profile), (url) => url.startsWith(appUrl), chromium, () => '');
    keep(() => page.close());
    const port = devToolsPort(profile);
    const devTools = `http://127.0.0.1:${port}`;
    const savedDir = join(profile, 'e2e-saved');
    mkdirSync(savedDir);
    await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: savedDir });
    return {
      platform: 'browser',
      page,
      savedDir,
      pageCount: async () => (await pageTargets(port)).filter((t) => t.type === 'page').length,
      takeOpenedUrls: async () => {
        const opened = (await pageTargets(port)).filter((t) => t.type === 'page' && !t.url.startsWith(appUrl));
        for (const tab of opened) await fetch(`${devTools}/json/close/${tab.id}`);
        return opened.map((t) => t.url);
      },
      recentOutput: () => '',
      openSecondTab: async ({ guarded = false, before = '' } = {}) => {
        const response = await fetch(`${devTools}/json/new?about:blank`, { method: 'PUT' });
        const tab = (await response.json()) as DevToolsTarget;
        const second = await Page.connect(tab.webSocketDebuggerUrl);
        await slowDown(second);
        // Past the one-tab limit unless the flow is about it: only a test can set this before the app runs.
        const source = `${guarded ? '' : 'window.__AXIOMFORGE_UNGUARDED__ = true;'}${before}`;
        if (source) await second.send('Page.addScriptToEvaluateOnNewDocument', { source });
        await second.send('Page.navigate', { url: appUrl });
        return {
          page: second,
          close: async () => {
            second.close();
            await fetch(`${devTools}/json/close/${tab.id}`);
          },
        };
      },
    };
  });
}

/** Newest modification time under `dir` (files only). */
function newest(dir: string): number {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) latest = Math.max(latest, statSync(join(entry.parentPath, entry.name)).mtimeMs);
  }
  return latest;
}

/** A release build older than the code it should contain would test yesterday's app. */
function requireCurrentBuild(): void {
  const built = statSync(DESKTOP_EXE).mtimeMs;
  const sources = Math.max(
    newest(join(ROOT, 'src')),
    newest(join(ROOT, 'src-tauri/src')),
    newest(join(ROOT, 'src-tauri/store/src')),
    statSync(join(ROOT, 'index.html')).mtimeMs,
    statSync(join(ROOT, 'src-tauri/tauri.conf.json')).mtimeMs,
  );
  if (sources > built) throw new Error('The release build is older than the source. Run: bun tauri build --no-bundle');
  // The agents' reader is built apart (F106 runs it), from the bundle and its own and the store's Rust. Not from src/:
  // a change there that leaves the bundle as it was builds nothing.
  const reader = Math.max(
    statSync(join(ROOT, 'dist-agent/reader.js')).mtimeMs,
    newest(join(ROOT, 'src-tauri/reader/src')),
    newest(join(ROOT, 'src-tauri/store/src')),
  );
  if (existsSync(READER_EXE) && reader > statSync(READER_EXE).mtimeMs) {
    throw new Error('The release reader is older than the source. Run in src-tauri: cargo build --release -p axiomforge-reader');
  }
}

/** The release app on a fresh scratch data folder (or `dataDir`, e.g. one set up to fail). */
export async function launchDesktop(dataDir?: string): Promise<Target> {
  if (process.platform !== 'win32') throw new Error('the desktop target needs Windows (WebView2)');
  if (!existsSync(DESKTOP_EXE)) throw new Error(`No release build at ${DESKTOP_EXE}. Run: bun tauri build --no-bundle`);
  requireCurrentBuild();
  return holding(async (keep) => {
    // This launch's own, whatever data folder it is given.
    const scratch = mkdtempSync(join(tmpdir(), 'axiomforge-e2e-desktop-'));
    keep(() => removeWhenFree(scratch));
    const dir = dataDir ?? join(scratch, 'data');
    mkdirSync(dir, { recursive: true });
    // Links the shell would open in the user's browser are logged here instead (main.rs open_externally).
    const openLog = join(scratch, 'opened.log');
    const savedDir = join(scratch, 'e2e-saved');
    mkdirSync(savedDir);
    const folderPick = join(scratch, 'pick-folder.txt');
    const menuLog = join(scratch, 'text-menus.log');
    // The webview's data folder is inside the app's (main.rs data_dirs); WebView2 puts its profile there.
    const profile = join(dir, 'webview', 'EBWebView');
    rmSync(join(profile, 'DevToolsActivePort'), { force: true });
    const app = Bun.spawn([DESKTOP_EXE], {
      env: {
        ...process.env,
        AXIOMFORGE_DATA_DIR: dir,
        AXIOMFORGE_OPEN_LOG: openLog,
        AXIOMFORGE_SAVE_PATH: join(savedDir, 'backup.json'),
        AXIOMFORGE_PICK_FOLDER: folderPick,
        AXIOMFORGE_MENU_LOG: menuLog,
        AXIOMFORGE_WEBVIEW_ARGS: desktopWebviewArgs(),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    keep(async () => {
      app.kill();
      await app.exited;
    });
    const output = [tail(app.stdout), tail(app.stderr)];
    let ended = '';
    void app.exited.then((code) => (ended = `the app ended with exit code ${code} at ${new Date().toLocaleTimeString()}`));
    const recentOutput = () => [...output.map((read) => read()), ended].filter(Boolean).join('\n');
    const page = await startPage('desktop', () => devToolsPort(profile), (url) => url.startsWith(DESKTOP_APP_URL), app, recentOutput);
    keep(() => page.close());
    parkWindow(app.pid);
    const port = devToolsPort(profile);
    return {
      platform: 'desktop',
      page,
      savedDir,
      folderPick,
      menuLog,
      dataDir: dir,
      pageCount: async () => (await pageTargets(port)).filter((t) => t.type === 'page').length,
      takeOpenedUrls: async () => {
        if (!existsSync(openLog)) return [];
        const urls = readFileSync(openLog, 'utf8').split(/\r?\n/).filter(Boolean);
        rmSync(openLog, { force: true });
        return urls;
      },
      recentOutput,
      closeWindow: async () => {
        // CloseMainWindow posts WM_CLOSE to the process's main window: what the X button sends.
        const close = Bun.spawn(['powershell', '-NoProfile', '-NonInteractive', '-Command', `if (-not (Get-Process -Id ${app.pid}).CloseMainWindow()) { exit 1 }`], {
          stdout: 'pipe',
          stderr: 'pipe',
        });
        if ((await close.exited) !== 0) throw new Error(`could not close the app's window: ${await new Response(close.stderr).text()}`);
        const code = await Promise.race([app.exited, sleep(15_000).then(() => null)]);
        if (code === null) throw new Error("the app didn't exit within 15 s of its window closing");
        return code;
      },
      armCloseWindow: async () => {
        const find = Bun.spawnSync(['powershell', '-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${app.pid}).MainWindowHandle`]);
        const hwnd = BigInt(find.stdout.toString().trim() || '0');
        if (!hwnd) throw new Error("could not find the app's window");
        const { dlopen, FFIType } = await import('bun:ffi');
        const user32 = dlopen('user32.dll', { PostMessageW: { args: [FFIType.u64, FFIType.u32, FFIType.u64, FFIType.i64], returns: FFIType.i32 } });
        return async () => {
          const posted = user32.symbols.PostMessageW(hwnd, 0x10 /* WM_CLOSE: what the X button sends */, 0n, 0n);
          user32.close();
          if (!posted) throw new Error("could not post WM_CLOSE to the app's window");
          const code = await Promise.race([app.exited, sleep(15_000).then(() => null)]);
          if (code === null) throw new Error("the app didn't exit within 15 s of its window closing");
          return code;
        };
      },
    };
  });
}

/**
 * WebView2's processes outlive the app by a moment: they keep the data folder locked (EBUSY, seen
 * 2026-12-03) and can write into it again after it was removed. So wait, look, and retry, and leave the
 * folder in the temp dir rather than fail a run that passed.
 */
export async function removeWhenFree(dir: string, attempts = 40): Promise<void> {
  let failure = 'it came back after being removed';
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      failure = String(error);
    }
    await sleep(500);
    if (!existsSync(dir)) return;
  }
  console.log(`note: left ${dir} behind (${failure})`);
}
