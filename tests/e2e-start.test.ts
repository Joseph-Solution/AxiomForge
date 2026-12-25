// Waiting for a platform to start (scripts/e2e/start.ts), on a clock of its own: a slow machine is waited
// for, a fault of the app is not, and every failure says how far the start came (decision #106).

import { describe, expect, test } from 'bun:test';
import { awaitStart, formatTimes, StartError, type DevToolsTarget, type PageState, type StartSteps } from '../scripts/e2e/start';

const APP = 'http://tauri.localhost/';
const target = (url: string, type = 'page'): DevToolsTarget => ({ id: url, type, url, webSocketDebuggerUrl: `ws:${url}` });
const never = new Promise<never>(() => {});

/** Runs a start; `steps` see the virtual time in ms. Time moves only when everything waits for it. */
async function start(steps: (now: () => number, sleep: (ms: number) => Promise<void>) => Partial<StartSteps<string>>) {
  let time = 0;
  const timers: Array<{ at: number; go: () => void }> = [];
  const sleep = (ms: number) => new Promise<void>((go) => void timers.push({ at: time + ms, go }));
  const now = () => time;
  let done = false;
  const result = awaitStart<string>({
    targets: async () => [target(APP)],
    isApp: (url) => url.startsWith(APP),
    connect: async (t) => t.url,
    look: async () => ({ url: APP, readyState: 'complete', ready: true }),
    exited: () => null,
    now,
    sleep,
    ...steps(now, sleep),
  }).then(
    ({ page, times }) => ({ page, times, error: null }),
    (error: StartError<string>) => ({ page: error.page, times: error.times, error }),
  );
  void result.then(() => (done = true));
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve));
    if (done) return { ...(await result), took: time };
    timers.sort((a, b) => a.at - b.at);
    const timer = timers.shift()!;
    time = Math.max(time, timer.at);
    timer.go();
  }
}
const at = (times: Array<[string, number]>) => Object.fromEntries(times.map(([phase, ms]) => [phase, Math.round(ms / 1000)]));
const until = (now: () => number, ms: number, state: PageState): PageState => (now() < ms ? { url: 'about:blank', readyState: 'loading', ready: false } : state);

describe('awaitStart', () => {
  test('a start as slow as CI’s slowest is waited for, and its phases are timed', async () => {
    const { page, times, error } = await start((now) => ({
      targets: async () => {
        if (now() < 70_000) throw new Error('connection refused');
        return [target(now() < 90_000 ? 'about:blank' : APP)];
      },
      look: async () => until(now, 130_000, { url: APP, readyState: 'complete', ready: now() > 140_000 }),
    }));
    expect(error).toBeNull();
    expect(page).toBe(APP);
    expect(at(times)).toEqual({ DevTools: 70, 'app page': 90, connected: 90, loaded: 130, ready: 140 });
    expect(formatTimes(times)).toStartWith('DevTools 70.');
  });

  test('a page that loaded without drawing the app fails soon after, with that page to describe', async () => {
    const { page, error, took } = await start((now) => ({
      targets: async () => {
        if (now() < 500) throw new Error('refused'); // over by then, so not what went wrong
        return [target(APP)];
      },
      look: async () => ({ url: APP, readyState: 'complete', ready: false }),
    }));
    expect(error!.message).toContain("the page loaded, but the app didn't draw its window within 20 s");
    expect(error!.message).toEndWith(`last seen: ${APP}, document complete, the app's window not drawn`);
    expect(page).toBe(APP);
    expect(took).toBeLessThan(25_000);
  });

  test('a page that takes a minute to load is still loading, not failing', async () => {
    const { error, times } = await start((now) => ({ look: async () => ({ url: APP, readyState: now() < 60_000 ? 'interactive' : 'complete', ready: now() > 61_000 }) }));
    expect(error).toBeNull();
    expect(at(times)).toMatchObject({ loaded: 60, ready: 61 });
  });

  test('only the app’s own page is attached to', async () => {
    const asked: string[] = [];
    const { error } = await start((now) => ({
      targets: async () => [target('devtools://x'), target(APP, 'worker'), target('about:blank'), ...(now() > 3_000 ? [target(APP)] : [])],
      connect: async (t) => (asked.push(`${t.type} ${t.url}`), t.url),
    }));
    expect(error).toBeNull();
    expect(asked).toEqual([`page ${APP}`]);
  });

  test('a window that never leaves about:blank fails at the end, and says so', async () => {
    const { page, error, times, took } = await start(() => ({ targets: async () => [target('about:blank')] }));
    expect(error!.message).toContain('it did not start within 240 s; last seen: pages about:blank');
    expect(page).toBeNull();
    expect(times.map(([phase]) => phase)).toEqual(['DevTools']);
    expect(took).toBeLessThan(250_000);
  });

  test('the app’s window on another page is not a start', async () => {
    const { error } = await start(() => ({ look: async () => ({ url: 'chrome-error://chromewebdata/', readyState: 'complete', ready: true }) }));
    expect(error!.message).toContain('last seen: chrome-error://chromewebdata/');
  });

  test('a page that never answers, or an attach that never ends, can’t stall the run', async () => {
    const mute = await start(() => ({ look: () => never }));
    expect(mute.error!.message).toContain('last seen: a page that did not answer');
    expect(mute.page).toBe(APP);
    let attempts = 0;
    const stuck = await start(() => ({ connect: () => (attempts++, never) }));
    expect(stuck.error!.message).toContain('it did not start within 240 s');
    expect(attempts).toBe(1);
    expect(Math.max(mute.took, stuck.took)).toBeLessThan(260_000);
  });

  test('a slow attach is kept; a refused one is tried again', async () => {
    let attempts = 0;
    const slow = await start((now) => ({
      connect: async (t) => {
        attempts++;
        while (now() < 45_000) await new Promise((resolve) => setImmediate(resolve));
        return t.url;
      },
    }));
    expect([slow.error, attempts]).toEqual([null, 1]);
    const refused = await start((now) => ({
      connect: async (t) => {
        if (now() < 2_000) throw new Error('could not connect');
        return t.url;
      },
    }));
    expect(refused.error).toBeNull();
  });

  test('an app that quits fails at once, with its exit code and the last error', async () => {
    const { error, took } = await start((now) => ({
      targets: () => Promise.reject(new Error('refused')),
      exited: () => (now() > 1_000 ? 101 : null),
    }));
    expect(error!.message).toContain('it exited with code 101 before it was ready');
    expect(error!.message).toContain('refused');
    expect(took).toBeLessThan(2_000);
  });

  test('an answer that comes after a deadline is a failure, even if it says the app is ready (I-21)', async () => {
    // Asked 1 s before the 20 s after the load are up; it answers "ready" 8.9 s later.
    const draw = await start((now) => ({
      look: async () => {
        const asked = now();
        if (asked < 19_000) return { url: APP, readyState: 'complete', ready: false };
        while (now() < asked + 8_900) await new Promise((resolve) => setImmediate(resolve));
        return { url: APP, readyState: 'complete', ready: true };
      },
    }));
    expect(draw.error?.message).toContain("the app didn't draw its window within 20 s");
    expect(draw.took).toBeLessThanOrEqual(20_100);
    // Asked 1 s before the 240 s are up, while still loading; the answer says loaded and ready 8.9 s later.
    const total = await start((now) => ({
      look: async () => {
        const asked = now();
        if (asked < 239_000) return { url: APP, readyState: 'loading', ready: false };
        while (now() < asked + 8_900) await new Promise((resolve) => setImmediate(resolve));
        return { url: APP, readyState: 'complete', ready: true };
      },
    }));
    expect(total.error?.message).toContain('it did not start within 240 s');
    expect(total.took).toBeLessThanOrEqual(240_100);
    // Answers at once, but on a machine so busy that its timers fire 5 s late, the deadline went by
    // while it waited to ask again.
    const busy = await start((now, sleep) => ({
      look: async () => ({ url: APP, readyState: 'complete', ready: now() > 20_000 }),
      sleep: (ms) => sleep(ms + 5_000),
    }));
    expect(busy.error?.message).toContain("the app didn't draw its window within 20 s");
  });

  test('a start over 20 s asks once what the machine is doing; a quick one never does', async () => {
    const asked: number[] = [];
    const slow = (now: () => number) => () => void asked.push(Math.round(now() / 1000));
    await start((now) => ({ slow: slow(now) }));
    expect(asked).toEqual([]);
    await start((now) => ({ slow: slow(now), look: async () => until(now, 60_000, { url: APP, readyState: 'complete', ready: true }) }));
    expect(asked).toEqual([20]);
  });
});
