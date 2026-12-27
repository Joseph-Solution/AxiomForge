// Desktop close order: view settings first, then settle editors, then wait for queued graph writes.
// Mocks Tauri's runtime and window close hook, and puts them back in afterAll.

import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import * as tauriCore from '@tauri-apps/api/core';
import * as tauriWindow from '@tauri-apps/api/window';
import { graphStore } from '../src/store';
import { viewSettings } from '../src/ui/viewSettings';

const real = { core: { ...tauriCore }, window: { ...tauriWindow } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type CloseHandler = (event: { preventDefault(): void }) => Promise<void> | void;
let onClose: CloseHandler | null = null;

let guardUnsavedEdits: typeof import('../src/app/unsavedGuard').guardUnsavedEdits;
let SaveScheduler: typeof import('../src/editor/saveScheduler').SaveScheduler;

beforeAll(async () => {
  mock.module('@tauri-apps/api/core', () => ({ ...real.core, isTauri: () => true }));
  mock.module('@tauri-apps/api/window', () => ({
    ...real.window,
    getCurrentWindow: () => ({
      onCloseRequested: (fn: CloseHandler) => {
        onClose = fn;
        return Promise.resolve(() => {
          if (onClose === fn) onClose = null;
        });
      },
    }),
  }));
  ({ guardUnsavedEdits } = await import('../src/app/unsavedGuard'));
  ({ SaveScheduler } = await import('../src/editor/saveScheduler'));
});

afterAll(() => {
  mock.module('@tauri-apps/api/core', () => real.core);
  mock.module('@tauri-apps/api/window', () => real.window);
});

afterEach(() => {
  onClose = null;
});

describe('desktop window close order', () => {
  test('flushes view settings before settling editors, and drains graph writes after editors settle', async () => {
    const order: string[] = [];
    const viewSpy = spyOn(viewSettings, 'flush').mockImplementation(async () => {
      order.push('viewSettings');
    });
    let releaseGraph = () => {};
    let graphHeld = false;
    const graphSpy = spyOn(graphStore, 'flushWrites').mockImplementation(async () => {
      order.push('graphWrites:start');
      if (graphHeld) await new Promise<void>((resolve) => (releaseGraph = resolve));
      order.push('graphWrites:done');
    });

    const target = Object.assign(new EventTarget(), {
      document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    }) as unknown as Window;
    const stop = guardUnsavedEdits(() => {}, target, {
      claim: async () => {},
      leave: () => false,
    });

    let releaseEditor = () => {};
    const scheduler = new SaveScheduler({
      snapshot: () => 'dirty body',
      task: async () => {
        order.push('editor:start');
        await new Promise<void>((resolve) => (releaseEditor = resolve));
        order.push('editor:done');
      },
      delayMs: 1000,
      stage: () => {},
    });
    scheduler.schedule();

    try {
      expect(onClose).not.toBeNull();
      let prevented = false;
      let closed = false;
      const closing = Promise.resolve(onClose!({ preventDefault: () => (prevented = true) })).then(() => (closed = true));

      await sleep(0);
      // View settings flushed before editors settled; graph writes must NOT have drained yet.
      expect(order).toEqual(['viewSettings', 'editor:start']);

      // Simulate a link queued while the dirty editor save is still settling.
      graphHeld = true;
      releaseEditor();
      await sleep(0);

      // Window must still be waiting for the graph write queued during editor settlement.
      expect(closed).toBe(false);
      expect(order).toEqual(['viewSettings', 'editor:start', 'editor:done', 'graphWrites:start']);

      releaseGraph();
      await closing;
      expect(prevented).toBe(false);
      expect(order).toEqual(['viewSettings', 'editor:start', 'editor:done', 'graphWrites:start', 'graphWrites:done']);
    } finally {
      releaseEditor();
      releaseGraph();
      stop();
      viewSpy.mockRestore();
      graphSpy.mockRestore();
    }
  });
});
