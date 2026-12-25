// Keeps the computer's own mouse away from the desktop app under test. Its window is a real one: a mouse that
// crosses it sends the page moves no flow made, and the block handle goes as the pointer leaves the note (F08, F09).

import { dlopen, ptr } from 'bun:ffi';

const user32 = () =>
  dlopen('user32.dll', {
    FindWindowExW: { args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'ptr' },
    GetWindowThreadProcessId: { args: ['ptr', 'ptr'], returns: 'u32' },
    IsWindowVisible: { args: ['ptr'], returns: 'i32' },
    GetSystemMetrics: { args: ['i32'], returns: 'i32' },
    SetWindowPos: { args: ['ptr', 'ptr', 'i32', 'i32', 'i32', 'i32', 'u32'], returns: 'i32' },
    GetWindowRect: { args: ['ptr', 'ptr'], returns: 'i32' },
  }).symbols;

const SWP_NOSIZE_NOZORDER_NOACTIVATE = 0x1 | 0x4 | 0x10;
/** Where the screens together start and how wide they are (SM_XVIRTUALSCREEN, SM_CXVIRTUALSCREEN). */
const [SCREENS_LEFT, SCREENS_WIDTH] = [76, 78];

/** Moves the window of `pid` to the right of every screen, at the same size; it stays visible, so it still draws. Windows only. */
export function parkWindow(pid: number): void {
  const api = user32();
  const owner = new Uint32Array(1);
  const screensEnd = api.GetSystemMetrics(SCREENS_LEFT) + api.GetSystemMetrics(SCREENS_WIDTH);
  let parked = 0;
  for (let window = api.FindWindowExW(null, null, null, null); window; window = api.FindWindowExW(null, window, null, null)) {
    api.GetWindowThreadProcessId(window, ptr(owner));
    if (owner[0] !== pid || !api.IsWindowVisible(window)) continue;
    api.SetWindowPos(window, null, screensEnd + 100, 0, 0, 0, SWP_NOSIZE_NOZORDER_NOACTIVATE);
    const rect = new Int32Array(4);
    api.GetWindowRect(window, ptr(rect));
    if (rect[0] < screensEnd) throw new Error(`the app's window could not be moved off the screen (it is at ${rect[0]}, the screens end at ${screensEnd})`);
    parked++;
  }
  if (!parked) throw new Error("could not find the app's window, to keep the mouse away from it");
}
