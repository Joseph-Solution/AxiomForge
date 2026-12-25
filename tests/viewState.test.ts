// View settings (T1.8): reading stored values defensively, and writing them once they stop changing.

import { describe, expect, test } from 'bun:test';
import type { JsonValue } from '../src/store/interface';
import {
  DEFAULT_VIEWPORT,
  MAX_ZOOM,
  MIN_ZOOM,
  SettingsWriter,
  parseCenterView,
  parseViewport,
  readSetting,
} from '../src/ui/viewState';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('parseCenterView', () => {
  test('reads the two views and nothing else', () => {
    expect(parseCenterView('editor')).toBe('editor');
    expect(parseCenterView('whiteboard')).toBe('whiteboard');
    for (const bad of [null, '', 'Whiteboard', 'outline', 1, true, ['editor'], { view: 'editor' }] as JsonValue[]) expect(parseCenterView(bad)).toBeNull();
  });
});

describe('parseViewport', () => {
  test('reads a pan and zoom, and brings the zoom into range', () => {
    expect(parseViewport({ x: -120.5, y: 48, k: 0.75 })).toEqual({ x: -120.5, y: 48, k: 0.75 });
    expect(parseViewport({ x: 0, y: 0, k: 50 })).toEqual({ x: 0, y: 0, k: MAX_ZOOM });
    expect(parseViewport({ x: 0, y: 0, k: 0.001 })).toEqual({ x: 0, y: 0, k: MIN_ZOOM });
  });

  test('refuses what no pan or zoom could be', () => {
    const bad: JsonValue[] = [
      null,
      'x',
      [1, 2, 1],
      {},
      { x: 0, y: 0 },
      { x: '0', y: 0, k: 1 },
      { x: 0, y: null, k: 1 },
      { x: 0, y: 0, k: 0 },
      { x: 0, y: 0, k: -1 },
      { x: 1e12, y: 0, k: 1 },
      { x: 0, y: -1e12, k: 1 },
    ];
    for (const value of bad) expect([value, parseViewport(value)]).toEqual([value, null]);
    // JSON can't hold NaN or Infinity, but a value made in code can.
    expect(parseViewport({ x: Number.NaN, y: 0, k: 1 })).toBeNull();
    expect(parseViewport({ x: 0, y: 0, k: Number.POSITIVE_INFINITY })).toBeNull();
  });
});

describe('readSetting', () => {
  test('the stored value when it makes sense, else the default; a failed read never throws', async () => {
    const stored = (value: JsonValue | null) => ({ getUiState: async () => value });
    expect(await readSetting(stored('whiteboard'), 'centerView', parseCenterView, 'editor')).toBe('whiteboard');
    expect(await readSetting(stored(null), 'centerView', parseCenterView, 'editor')).toBe('editor');
    expect(await readSetting(stored({ x: 'no' }), 'viewport:v', parseViewport, DEFAULT_VIEWPORT)).toEqual(DEFAULT_VIEWPORT);
    const warn = console.warn;
    console.warn = () => {};
    try {
      const failing = { getUiState: () => Promise.reject(new Error('database is locked')) };
      expect(await readSetting(failing, 'centerView', parseCenterView, 'editor')).toBe('editor');
    } finally {
      console.warn = warn;
    }
  });
});

describe('SettingsWriter', () => {
  const recording = () => {
    const writes: Array<[string, JsonValue | null]> = [];
    return { writes, store: { setUiState: async (key: string, value: JsonValue | null) => void writes.push([key, value]) } };
  };

  test('a burst of changes is one write per key, of the newest value, once they stop', async () => {
    const { writes, store } = recording();
    const writer = new SettingsWriter(store, 30);
    for (let i = 0; i < 20; i++) writer.set('viewport:v', { x: i, y: 0, k: 1 });
    writer.set('centerView', 'whiteboard');
    await wait(10);
    expect(writes).toEqual([]);
    await wait(60);
    expect(writes).toEqual([
      ['viewport:v', { x: 19, y: 0, k: 1 }],
      ['centerView', 'whiteboard'],
    ]);
  });

  test('flush writes what is pending at once, and only once', async () => {
    const { writes, store } = recording();
    const writer = new SettingsWriter(store, 10_000);
    writer.set('centerView', 'whiteboard');
    await writer.flush();
    expect(writes).toEqual([['centerView', 'whiteboard']]);
    await writer.flush();
    expect(writes).toHaveLength(1);
  });

  test('a failed write is logged, never thrown, and the next change is written', async () => {
    let fail = true;
    const writes: JsonValue[] = [];
    const store = {
      setUiState: async (_key: string, value: JsonValue | null) => {
        if (fail) throw new Error('disk full');
        writes.push(value);
      },
    };
    const warned: unknown[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void warned.push(args);
    try {
      const writer = new SettingsWriter(store, 10_000);
      writer.set('centerView', 'whiteboard');
      await writer.flush();
      expect(warned).toHaveLength(1);
      fail = false;
      writer.set('centerView', 'editor');
      await writer.flush();
      expect(writes).toEqual(['editor']);
    } finally {
      console.warn = warn;
    }
  });

  test('the page going away writes what is pending', async () => {
    const { writes, store } = recording();
    const writer = new SettingsWriter(store, 10_000);
    const target = new EventTarget() as unknown as Window;
    const doc = new EventTarget() as EventTarget & { visibilityState: string };
    doc.visibilityState = 'visible';
    Object.assign(target, { document: doc });
    const stop = writer.flushOnPageExit(target);
    writer.set('centerView', 'whiteboard');
    target.dispatchEvent(new Event('pagehide'));
    await wait(0);
    expect(writes).toEqual([['centerView', 'whiteboard']]);
    stop();
    writer.set('centerView', 'editor');
    target.dispatchEvent(new Event('beforeunload'));
    await wait(0);
    expect(writes).toHaveLength(1);
  });
});
