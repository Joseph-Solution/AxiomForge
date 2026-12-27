// The e2e flow list itself (scripts/e2e/flows.ts): a subset run must include what its flows build on.
// See docs/plan/feature-matrix.md.
import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flows, selectFlows, type Flow } from '../scripts/e2e/flows';
import { UNSAFE_PORTS, desktopWebviewArgs, devToolsPort, removeWhenFree, serveBuild } from '../scripts/e2e/targets';

const ids = (list: Flow[]) => list.map((f) => f.id);

describe('e2e flow dependencies', () => {
  test('every need is an existing flow that runs earlier', () => {
    const position = new Map(flows.map((f, i) => [f.id, i]));
    for (const [i, flow] of flows.entries()) {
      for (const need of flow.needs ?? []) {
        expect(position.has(need), `${flow.id} needs unknown ${need}`).toBe(true);
        expect(position.get(need)! < i, `${flow.id} needs ${need}, which runs after it`).toBe(true);
      }
    }
  });

  test('flow ids are unique', () => {
    expect(new Set(ids(flows)).size).toBe(flows.length);
  });

  test('a subset run adds what it builds on, transitively, in list order', () => {
    expect(ids(selectFlows(flows, ['F18']))).toEqual(['F02', 'F16', 'F18']);
    expect(ids(selectFlows(flows, ['F14']))).toEqual(['F02', 'F10', 'F13', 'F14']);
    expect(ids(selectFlows(flows, ['F22']))).toEqual(['F22']);
    expect(ids(selectFlows(flows, []))).toEqual(ids(flows));
  });

  test('an unknown id is an error, not an empty run', () => {
    expect(() => selectFlows(flows, ['F9999'])).toThrow('no flow F9999');
  });
});

describe('desktop WebView2 arguments', () => {
  test("one --disable-features keeps wry's defaults and the no-throttling features", () => {
    const args = desktopWebviewArgs().split(' ');
    const disabled = args.filter((a) => a.startsWith('--disable-features='));
    // Chromium keeps only the last of a repeated switch: two would silently drop one list.
    expect(disabled).toHaveLength(1);
    const features = disabled[0].slice('--disable-features='.length).split(',');
    for (const f of ['msWebOOUI', 'msPdfOOUI', 'msSmartScreenProtection', 'CalculateNativeWinOcclusion', 'IntensiveWakeUpThrottling']) {
      expect(features).toContain(f);
    }
    expect(args).toContain('--remote-debugging-port=0');
    expect(args).toContain('--disable-renderer-backgrounding');
  });
});

describe('runs from several folders at once', () => {
  const scratch = () => mkdtempSync(join(tmpdir(), 'axiomforge-e2e-test-'));

  test('two builds are served at the same time, each on a port of its own, each its own page', async () => {
    const serve = async (text: string) => {
      const root = scratch();
      mkdirSync(join(root, 'dist'));
      writeFileSync(join(root, 'dist/index.html'), text);
      return { root, ...(await serveBuild(root)) };
    };
    const runs = await Promise.all([serve('first'), serve('second')]);
    try {
      expect(runs[0].url).not.toBe(runs[1].url);
      for (const [i, run] of runs.entries()) {
        expect(await (await fetch(run.url)).text()).toBe(['first', 'second'][i]);
        expect(UNSAFE_PORTS.has(Number(new URL(run.url).port))).toBe(false);
      }
    } finally {
      for (const run of runs) {
        await run.close();
        rmSync(run.root, { recursive: true, force: true });
      }
    }
  });

  test("a browser's DevTools port is read from its own profile, and only once it is written in full", () => {
    const profile = scratch();
    try {
      expect(() => devToolsPort(profile)).toThrow('DevToolsActivePort');
      writeFileSync(join(profile, 'DevToolsActivePort'), '123');
      expect(() => devToolsPort(profile)).toThrow('has not written its DevTools port yet');
      writeFileSync(join(profile, 'DevToolsActivePort'), '12345\n/devtools/browser/abc');
      expect(devToolsPort(profile)).toBe(12345);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });
});

describe('removing a scratch folder', () => {
  test('one written into again after its removal is removed again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'axiomforge-e2e-test-'));
    const late = setTimeout(() => mkdirSync(dir, { recursive: true }), 100);
    try {
      await removeWhenFree(dir);
      await Bun.sleep(200); // past the late write, however soon the removal ended
      expect(existsSync(dir)).toBe(false);
    } finally {
      clearTimeout(late);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('one that stays is named, and nothing throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'axiomforge-e2e-test-'));
    const back = setInterval(() => mkdirSync(dir, { recursive: true }), 50);
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await removeWhenFree(dir, 2);
      expect(log.mock.calls.flat().join('\n')).toContain(`left ${dir} behind`);
    } finally {
      clearInterval(back);
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
