// The e2e flow list itself (scripts/e2e/flows.ts): a subset run must include what its flows build on.
// See docs/plan/feature-matrix.md.
import { describe, expect, test } from 'bun:test';
import { flows, selectFlows, type Flow } from '../scripts/e2e/flows';
import { desktopWebviewArgs, requireFree } from '../scripts/e2e/targets';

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
    expect(() => selectFlows(flows, ['F99'])).toThrow('no flow F99');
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
    expect(args).toContain('--remote-debugging-port=9333');
    expect(args).toContain('--disable-renderer-backgrounding');
  });
});

test('a launch waits for the last app’s port to be let go, and refuses one that stays in use', async () => {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json([]) });
  const port = server.port!;
  await expect(requireFree(port, 'test app', 200)).rejects.toThrow(`port ${port} is already in use`);
  setTimeout(() => void server.stop(true), 300);
  await requireFree(port, 'test app', 5_000);
});
