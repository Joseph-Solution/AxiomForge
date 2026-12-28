// Loads the Rust SQLite crate (src-tauri/store) through bun:ffi, so the store contract runs on the
// same Rust code the Tauri app uses. Builds the crate first; needs Rust (see getting-started). The same
// step builds the agents' reader: built apart, its dependencies would compile the store a second time,
// into a DLL that can't replace the one this process has loaded.

import { afterAll } from 'bun:test';
import { CString, dlopen, FFIType, suffix, type Pointer } from 'bun:ffi';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SqliteRequest, SqliteResponse, SqliteTransport } from '../src/store/tauriSqliteStore';

const workspace = resolve(import.meta.dir, '../src-tauri');
// Its own target folder: the build never waits on (or locks a DLL for) `bun tauri dev`'s build.
const targetDir = join(workspace, 'target', 'bun-ffi');

export const readerProgram = join(targetDir, 'debug', process.platform === 'win32' ? 'axiomforge-reader.exe' : 'axiomforge-reader');

function run(cmd: string[], cwd: string, input = '') {
  const done = Bun.spawnSync(cmd, { cwd, stdin: Buffer.from(input), stdout: 'pipe', stderr: 'pipe' });
  if (done.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed:\n${done.stderr}`);
}

function buildCrate(): string {
  run(['bun', 'scripts/build-reader.ts'], resolve(workspace, '..')); // the program embeds it
  run(['cargo', 'build', '--quiet', '-p', 'axiomforge-store', '-p', 'axiomforge-reader', '--target-dir', targetDir], workspace);
  const file = process.platform === 'win32' ? `axiomforge_store.${suffix}` : `libaxiomforge_store.${suffix}`;
  return join(targetDir, 'debug', file);
}

const lib = dlopen(buildCrate(), {
  axiomforge_store_open: { args: [FFIType.cstring], returns: FFIType.ptr },
  axiomforge_store_call: { args: [FFIType.ptr, FFIType.cstring], returns: FFIType.ptr },
  axiomforge_string_free: { args: [FFIType.ptr], returns: FFIType.void },
  axiomforge_store_close: { args: [FFIType.ptr], returns: FFIType.void },
});

const cstring = (value: string) => Buffer.from(`${value}\0`, 'utf8');

/** Every database still open, closed before the temporary folders are removed. */
const openDatabases = new Set<() => void>();

/** Opens the database file at `path` (created and migrated on first open). `callSync` is for the reader's bundle. */
export function openRustDatabase(path: string): SqliteTransport & { callSync(request: SqliteRequest): SqliteResponse } {
  let handle: Pointer | bigint | null = lib.symbols.axiomforge_store_open(cstring(path));
  if (!handle) throw new Error(`Could not open SQLite database at ${path}`);
  const close = () => {
    if (handle) lib.symbols.axiomforge_store_close(handle);
    handle = null;
    openDatabases.delete(close);
  };
  openDatabases.add(close);
  const callSync = (request: SqliteRequest): SqliteResponse => {
    if (!handle) return { ok: false, error: 'store is closed' };
    const reply = lib.symbols.axiomforge_store_call(handle, cstring(JSON.stringify(request)));
    if (!reply) throw new Error('axiomforge_store_call returned null');
    try {
      return JSON.parse(new CString(reply).toString()) as SqliteResponse;
    } finally {
      lib.symbols.axiomforge_string_free(reply);
    }
  };
  return { call: async (request) => callSync(request), callSync, close };
}

/** Switches agent access on for the notes in `folder`, so that the reader answers. */
export function allowAgents(folder: string) {
  writeFileSync(join(folder, 'agent-access.json'), '{"on":true}\n');
}

/** Runs one statement in a process of its own: a second SQLite in this one would, on macOS and Linux,
 * drop the Rust store's file locks when it closes. */
export function runSql(path: string, sql: string, ...values: string[]) {
  // Through standard input: a command line can't hold a large body.
  const script = "import { Database } from 'bun:sqlite'; const [path, sql, values] = await Bun.stdin.json(); new Database(path).run(sql, values);";
  run([process.execPath, '-e', script], workspace, JSON.stringify([path, sql, values]));
}

/**
 * A temporary directory for a test file's databases. After its tests, every database still open is closed
 * (Windows can't delete an open file) and the directory removed. That is some hundreds of databases, 2 s
 * locally and more than 5 s on a slow runner, so it has a limit of its own, longer than that of tests/setup.ts.
 */
export function tempDatabaseDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'axiomforge-test-'));
  afterAll(() => {
    for (const close of [...openDatabases]) close();
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
  return dir;
}
