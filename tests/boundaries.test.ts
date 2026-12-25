// The linter holds the boundaries of docs/guides/contributing.md (Guardrails): the UI reaches data only
// through IGraphStore. `bun run lint` checks the real code; this checks that the rules in .oxlintrc.json
// still catch what they are for, on files planted in a folder of their own.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const OXLINT = join(ROOT, 'node_modules/oxlint/bin/oxlint');

const REFUSED = [
  `import Dexie from 'dexie'; export default Dexie;`,
  `export const db = import('dexie');`,
  `import { invoke } from '@tauri-apps/api/core'; export default invoke;`,
  `import * as tauri from '@tauri-apps/api/core'; export default tauri;`,
  `import { open } from '@tauri-apps/plugin-dialog'; export default open;`,
  `import { IndexedDbStore } from '../store/indexedDbStore'; export default IndexedDbStore;`,
  `import type { GraphTx } from '../store/graphTx'; export type T = GraphTx;`,
  `import { a } from '../store/inner/part'; export default a;`,
  `export { SqliteBackend } from '../store/tauriSqliteStore';`,
  `export const t = import('../store/tauriTransport');`,
  `localStorage.setItem('a', 'b');`,
  `window.localStorage.setItem('a', 'b');`,
  `globalThis.sessionStorage.clear();`,
  `export const { localStorage: kept } = window;`,
  `indexedDB.open('axiomforge');`,
  `window['indexedDB'].open('axiomforge');`,
];
const ALLOWED = [
  `import { graphStore } from '../store'; export default graphStore;`,
  `import { StateChangedError, type IGraphStore } from '../store/interface'; export type S = IGraphStore; export default StateChangedError;`,
  `import { repairFolders } from '../store/folders'; import { parseBackup } from '../store/backup'; export default [repairFolders, parseBackup];`,
  `import { isTauri } from '@tauri-apps/api/core'; export default isTauri;`,
  `import { getCurrentWindow } from '@tauri-apps/api/window'; export default getCurrentWindow;`,
];

let dir = '';
/** The planted files (by name) that the linter reports. */
let reported = new Set<string>();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'axiomforge-lint-'));
  copyFileSync(join(ROOT, '.oxlintrc.json'), join(dir, '.oxlintrc.json'));
  for (const folder of ['ui', 'store']) mkdirSync(join(dir, 'src', folder), { recursive: true });
  REFUSED.forEach((code, i) => {
    writeFileSync(join(dir, `src/ui/refused${i}.ts`), code);
    writeFileSync(join(dir, `src/store/refused${i}.ts`), code); // the store itself may
  });
  ALLOWED.forEach((code, i) => writeFileSync(join(dir, `src/ui/allowed${i}.tsx`), code));
  const lint = Bun.spawnSync([process.execPath, OXLINT, '-c', '.oxlintrc.json', '--format', 'json', 'src'], { cwd: dir });
  const found = JSON.parse(lint.stdout.toString()) as { diagnostics: Array<{ code: string; filename: string }> };
  reported = new Set(found.diagnostics.filter((d) => d.code.includes('no-restricted')).map((d) => d.filename.replaceAll('\\', '/').replace(/^.*src\//, '')));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the storage boundary, checked by the linter', () => {
  test.each(REFUSED.map((code, i) => [code, i] as const))('outside the store it refuses %s', (_, i) => {
    expect(reported.has(`ui/refused${i}.ts`)).toBe(true);
  });
  test.each(ALLOWED.map((code, i) => [code, i] as const))('it allows %s', (_, i) => {
    expect(reported.has(`ui/allowed${i}.tsx`)).toBe(false);
  });
  test('the store may do all of it', () => {
    expect([...reported].filter((file) => file.startsWith('store/'))).toEqual([]);
  });
});
