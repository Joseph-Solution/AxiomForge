// Waiting for a platform to start, phase by phase, so that a start that fails or drags says where it got
// to. On a CI runner the first WebView2 start took 2.5 to 62 s, and once more than 90 (decision #106).
// Headless tests: tests/e2e-start.test.ts.

export interface DevToolsTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

/** What an attached page says of itself. `ready`: the app drew its window (APP_READY). */
export interface PageState {
  url: string;
  readyState: string;
  ready: boolean;
}

/** The app's window is drawn: React runs and the list is there. */
export const APP_READY = `[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '+ Note')`;

export interface StartLimits {
  /** For the whole start. Long: a slow machine is not a fault of the app. */
  totalMs: number;
  /** From the page's `load` to the app's window. Short: by then the machine has done its part. */
  drawMs: number;
  /** For one question to the page: a page that hangs never answers. */
  answerMs: number;
  /** After this long, `slow` is called once, to see what the machine is doing meanwhile. */
  slowMs: number;
}
export const START_LIMITS: StartLimits = { totalMs: 240_000, drawMs: 20_000, answerMs: 10_000, slowMs: 20_000 };

export interface StartSteps<P> {
  /** The DevTools targets; rejects while nothing listens on the port. */
  targets(): Promise<DevToolsTarget[]>;
  /** The app's own page, not the `about:blank` a window opens with, nor another tool's. */
  isApp(url: string): boolean;
  connect(target: DevToolsTarget): Promise<P>;
  look(page: P): Promise<PageState>;
  /** The exit code of the process, once it has ended. */
  exited(): number | null;
  slow?(): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** When each phase was reached, in ms from the start of the wait. */
export type StartTimes = Array<[phase: string, ms: number]>;

export const formatTimes = (times: StartTimes): string => times.map(([phase, ms]) => `${phase} ${(ms / 1000).toFixed(1)} s`).join(', ') || 'nothing answered';

/** A start that didn't get there: how far it came, and its page if one was attached. */
export class StartError<P> extends Error {
  readonly times: StartTimes;
  readonly page: P | null;
  constructor(message: string, times: StartTimes, page: P | null) {
    super(message);
    this.name = 'StartError';
    this.times = times;
    this.page = page;
  }
}

export async function awaitStart<P>(steps: StartSteps<P>, limits: StartLimits = START_LIMITS): Promise<{ page: P; times: StartTimes }> {
  const began = steps.now();
  const passed = () => steps.now() - began;
  const times: StartTimes = [];
  const reached = (phase: string) => {
    if (!times.some(([name]) => name === phase)) times.push([phase, passed()]);
  };
  let trouble = '';
  let page: P | null = null;
  let connecting: Promise<P> | null = null;
  let seen = 'no page';
  let loadedAt: number | null = null;
  let toldSlow = false;
  const fail = (what: string) => new StartError(`${what}; last seen: ${seen}${trouble ? `; last error: ${trouble}` : ''}`, times, page);
  /** The time left before a deadline: the whole start's, and once the page has loaded, the app's to draw. */
  const left = () => Math.min(limits.totalMs - passed(), loadedAt === null ? Infinity : loadedAt + limits.drawMs - passed());
  /** Fails once a deadline is up, whatever the answer that came meanwhile said (I-21). */
  const inTime = () => {
    if (loadedAt !== null && passed() - loadedAt >= limits.drawMs) throw fail(`the page loaded, but the app didn't draw its window within ${limits.drawMs / 1000} s`);
    if (passed() >= limits.totalMs) throw fail(`it did not start within ${limits.totalMs / 1000} s`);
  };
  /** The answer, or null when there is none (yet): an error, or no reply in time, nor before a deadline. */
  const ask = <T>(question: Promise<T>): Promise<T | null> =>
    Promise.race([
      question.then(
        (answer) => ((trouble = ''), answer),
        (error: unknown) => ((trouble = String(error)), null),
      ),
      steps.sleep(Math.max(0, Math.min(limits.answerMs, left()))).then(() => null),
    ]);

  for (;;) {
    const code = steps.exited();
    if (code !== null) throw fail(`it exited with code ${code} before it was ready`);
    if (page === null) {
      const targets = await ask(steps.targets());
      if (targets) {
        reached('DevTools');
        const pages = targets.filter((t) => t.type === 'page');
        if (pages.length) seen = `pages ${pages.map((t) => t.url || '(no address)').join(', ')}`;
        const app = pages.find((t) => steps.isApp(t.url));
        if (app) {
          reached('app page');
          // One attempt, however slow: a second one would only load the machine more. A refused one starts over.
          connecting ??= steps.connect(app);
          connecting.catch(() => (connecting = null));
          page = await ask(connecting);
          if (page !== null) reached('connected');
        }
      }
    }
    if (page !== null) {
      const state = await ask(steps.look(page));
      seen = state ? `${state.url}, document ${state.readyState}, the app's window ${state.ready ? '' : 'not '}drawn` : 'a page that did not answer';
      if (state?.readyState === 'complete' && steps.isApp(state.url)) {
        reached('loaded');
        loadedAt ??= passed();
        inTime();
        if (state.ready) {
          reached('ready');
          return { page, times };
        }
      }
    }
    inTime();
    if (!toldSlow && passed() > limits.slowMs) {
      toldSlow = true;
      steps.slow?.();
    }
    await steps.sleep(100);
  }
}
