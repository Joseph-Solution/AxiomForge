// Files the user saves and opens. The one place that knows how each platform does it; the UI calls
// these. See docs/architecture/desktop-shell.md (Saving and opening files).

// Files the user picks, not storage (docs/architecture/desktop-shell.md#saving-and-opening-files).
// oxlint-disable-next-line no-restricted-imports
import { invoke, isTauri } from '@tauri-apps/api/core';

/**
 * Save a file called `name`; its extension is the file's type. In the desktop app the user picks where (src-tauri/src/files.rs):
 * its path once the file is complete on disk, or null if they cancelled. In a browser it is a download,
 * which the browser finishes and reports on its own: no path.
 */
export async function saveFile(name: string, content: string | Uint8Array<ArrayBuffer>): Promise<{ path?: string } | null> {
  if (isTauri()) {
    const path = await invoke<string | null>('save_file', typeof content === 'string' ? new TextEncoder().encode(content) : content, { headers: { 'file-name': name } });
    return path === null ? null : { path };
  }
  const url = URL.createObjectURL(new Blob([content], { type: name.endsWith('.zip') ? 'application/zip' : 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000); // a slow download still reads from it
  return {};
}

/**
 * Let the user pick one file and read it; null if they cancelled. WebView2 shows the OS dialog for a
 * file input too, so both platforms do the same. Call it straight from a click: browsers ask for one.
 */
export async function openTextFile(accept: string): Promise<string | null> {
  const [file] = (await pickFiles((input) => (input.accept = accept))) ?? [];
  return file ? file.text() : null;
}

export interface FolderFile {
  /** Inside the folder, with / between folders. */
  path: string;
  /** Milliseconds since 1970. */
  modifiedAt: number;
  /** The file's text, or null if it is neither UTF-8 nor marked as UTF-16 (`decodeText`). */
  readText(): Promise<string | null>;
}

/**
 * Let the user pick a folder: its name and all its files, those in its folders too. Null if they cancelled. Call it
 * straight from a click. The desktop app asks with the OS's folder dialog (`open_folder` in src-tauri/src/files.rs):
 * a file input there makes WebView2 ask "Upload N files to this site?" too (decision #86). The page then reads only
 * the files it needs, each by its path. A browser asks that question with no way around it.
 */
export async function openFolder(): Promise<{ name: string; files: FolderFile[] } | null> {
  if (isTauri()) {
    const picked = await invoke<{ name: string; files: Array<{ path: string; modifiedAt: number }> } | null>('open_folder');
    if (!picked) return null;
    const read = async (path: string) => decodeText(new Uint8Array(await invoke<ArrayBuffer>('read_folder_file', { path })));
    return { name: picked.name, files: picked.files.map(({ path, modifiedAt }) => ({ path, modifiedAt, readText: () => read(path) })) };
  }
  const files = await pickFiles((input) => (input.webkitdirectory = true));
  if (!files) return null;
  const [name = ''] = files[0]?.webkitRelativePath.split('/') ?? [];
  return {
    name,
    files: files.map((file) => ({
      path: file.webkitRelativePath.slice(name.length + 1),
      modifiedAt: file.lastModified,
      readText: async () => decodeText(new Uint8Array(await file.arrayBuffer())),
    })),
  };
}

export const hasAgentAccess = (): boolean => isTauri();

/** Reads `agent-access.json` beside the database; always false in a browser (docs/architecture/agent-access.md#the-switch). */
export const readAgentAccess = (): Promise<boolean> => (isTauri() ? invoke<boolean>('read_agent_access') : Promise.resolve(false));

/** Writes `agent-access.json` beside the database; throws on failure without changing the file. */
export const setAgentAccess = (on: boolean): Promise<boolean> => invoke<boolean>('set_agent_access', { on });

/** Bytes as text, or null if they are neither UTF-8 nor marked as UTF-16: guessing would garble them. */
export function decodeText(bytes: Uint8Array): string | null {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function pickFiles(setUp: (input: HTMLInputElement) => void): Promise<File[] | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    setUp(input);
    input.style.display = 'none';
    const done = () => input.remove();
    input.addEventListener('cancel', () => {
      done();
      resolve(null);
    });
    input.addEventListener('change', () => {
      const files = [...(input.files ?? [])];
      done();
      resolve(files);
    });
    document.body.append(input); // a detached input can be collected before its dialog answers
    input.click();
  });
}
